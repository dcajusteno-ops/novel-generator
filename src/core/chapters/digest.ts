import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { extractSchema, groundState, persistState, type ChapterState } from "../state/state.ts";
import { z } from "zod";

/**
 * P2：摘要 + 状态卡合并成一次调用。
 *
 * 两件事读的是同一章正文、要的是同一批事实（谁做了什么、现在还剩什么），
 * 拆成两次调用只是在重复付 prompt 钱。合并后一次拿到两档摘要和状态字段，
 * 任一字段校验失败仍可退回原来的两次调用。
 */

const summaryFields = {
  l1: z.string().min(10).max(150),
  l2: z.string().min(40).max(600),
  mood: z.string().min(2).max(20),
  newFacts: z
    .array(
      z.union([
        z.object({
          kind: z.enum(["person", "place", "item", "org", "power", "other"]),
          key: z.string().min(1).max(20),
          value: z.string().min(2).max(60),
        }),
        z.string().min(1).max(60),
      ]),
    )
    .max(8)
    .optional(),
};

const digestSchema = z.object({
  ...summaryFields,
  ...extractSchema.shape,
});

export interface ChapterDigest {
  l1: string;
  l2: string;
  mood: string;
  state: ChapterState;
}

export async function digestChapter(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal } = {},
): Promise<ChapterDigest | null> {
  const ch = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { content: string } | undefined;
  if (!ch?.content || ch.content.length < 200) return null;
  const cfg = requireLlm(db);

  const oc = db
    .prepare(`SELECT goal FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { goal: string } | undefined;

  const stage = `chapter.digest.${chapterIdx}`;
  const { value } = await callJson({
    cfg,
    schema: digestSchema,
    stage,
    maxTokens: 1400,
    temperature: 0.1,
    timeoutMs: 180_000,
    repairs: 1,
    signal: opts.signal,
    system: [
      "你是这本书的责任编辑兼状态记录员。给你一章正文，一次产出「摘要 + 当前状态」。只输出 JSON。",
      "摘要：l1 一句话 60 字内（谁做了什么、结果如何）；l2 300 字内按时间顺序记录关键动作、信息增量、结尾状态；mood 两三个字；newFacts 本章首次出现的专名/设定，最多 6 条。",
      "状态：只记本章明确写出、已经发生的事实。numbers 是当前余额不是变化量（中文数字也要换算成阿拉伯数字）；items 记物品当前状态 held/lost/used/destroyed/unknown；rank/location 是本章结束时的；timeLeft 是有明确期限的倒计时；threads 是本章新抛出未解决的悬念（≤3）；facts 是以后不能写错的硬事实（≤5）。",
      "所有 quote 必须逐字复制正文原句（8–80 字），找不到原句就不要输出这一条。",
      '【输出格式】{"l1":"……","l2":"……","mood":"紧张","newFacts":[],"numbers":[{"metric":"积分","value":120000,"quote":"账户里还剩十二万积分"}],"items":[{"name":"镇魂玺","status":"held","holder":"萧煜","quote":"镇魂玺被他收进袖中"}],"rank":"熟练","location":"皇城地牢","timeLeft":[{"what":"副本关闭","at":"六个时辰"}],"threads":[],"facts":[]}',
    ].join("\n"),
    user: [`本章目标：${oc?.goal ?? "（无）"}`, "", "【正文】", ch.content.slice(0, 13000)].join("\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
    },
  });

  const state = groundState(ch.content, value);
  const t = now();
  const chapterId = db
    .prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { id: string } | undefined;
  if (chapterId) {
    db.prepare(
      `INSERT INTO chapter_summary (chapter_id, project_id, chapter_idx, l1, l2, mood, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chapter_id) DO UPDATE SET l1=excluded.l1, l2=excluded.l2, mood=excluded.mood`,
    ).run(chapterId.id, projectId, chapterIdx, value.l1, value.l2, value.mood, t);
  }
  persistState(projectId, chapterIdx, state, ch.content, db);

  return { l1: value.l1, l2: value.l2, mood: value.mood, state };
}
