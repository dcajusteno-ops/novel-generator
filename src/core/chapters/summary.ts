import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { getLlmConfig } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";

const schema = z.object({
  l1: z.string().min(10).max(150),
  l2: z.string().min(40).max(600),
  mood: z.string().min(2).max(20),
  // 小模型经常把 newFacts 写成字符串数组；不能因为这个可选字段把整条摘要打回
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
});

export interface ChapterSummary {
  l1: string;
  l2: string;
  mood: string;
  newFacts?: { kind: "person" | "place" | "item" | "org" | "power" | "other"; key: string; value: string }[];
}

/**
 * 双档摘要：l1 用于滚动窗口（120 字内），l2 用于回溯（500 字内）。
 * 预算不够时降档，而不是重新生成——所以两档一起产出。
 */
export async function summarizeChapter(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
): Promise<ChapterSummary | null> {
  const cfg = getLlmConfig(db);
  if (!cfg) return null;

  const ch = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { content: string } | undefined;
  if (!ch?.content || ch.content.length < 200) return null;

  const oc = db
    .prepare(`SELECT goal FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { goal: string } | undefined;

  const { value } = await callJson({
    cfg,
    schema,
    stage: `chapter.summary.${chapterIdx}`,
    maxTokens: 900,
    temperature: 0.2,
    system: [
      "你是这本书的责任编辑。给你一章正文，你要写两档摘要，供后续章节保持连贯。",
      "只输出 JSON。不要评价文笔，只记录「发生了什么」。",
      "l1：一句话，60 字内，必须包含「谁做了什么、结果如何」。",
      "l2：300 字内，按时间顺序记录关键动作、信息增量、结尾状态。",
      "mood：本章主情绪，两三个字（如：憋屈 / 紧张 / 爽）。",
      "newFacts：本章首次出现的专名或设定，最多 6 条，没有就给空数组。",
      "不要编造正文里没有的东西。",
    ].join("\n"),
    user: [`本章目标：${oc?.goal ?? "（无）"}`, "", "正文：", ch.content.slice(0, 12000)].join("\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(ulid(), projectId, `chapter.summary.${chapterIdx}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
    },
  });

  const summary: ChapterSummary = {
    l1: value.l1,
    l2: value.l2,
    mood: value.mood,
    newFacts: value.newFacts
      ?.filter((item) => (typeof item === "string" ? item.trim().length > 0 : true))
      .slice(0, 6)
      .map((item) =>
        typeof item === "string"
          ? { kind: "other" as const, key: item.slice(0, 20), value: item.slice(0, 60) }
          : item,
      ),
  };

  const t = now();
  db.prepare(
    `INSERT INTO chapter_summary (chapter_id, project_id, chapter_idx, l1, l2, mood, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET l1=excluded.l1, l2=excluded.l2, mood=excluded.mood`,
  ).run(
    (db.prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`).get(projectId, chapterIdx) as unknown as { id: string }).id,
    projectId,
    chapterIdx,
    summary.l1,
    summary.l2,
    summary.mood,
    t,
  );

  return summary;
}

export function getRecentSummaries(
  projectId: string,
  beforeChapter: number,
  db: Db = ensureMigrated(),
  limit = 6,
): string {
  const rows = db
    .prepare(
      `SELECT chapter_idx, l1 FROM chapter_summary
        WHERE project_id = ? AND chapter_idx < ? ORDER BY chapter_idx DESC LIMIT ?`,
    )
    .all(projectId, beforeChapter, limit) as unknown as { chapter_idx: number; l1: string }[];
  return rows
    .reverse()
    .map((r) => `第${r.chapter_idx}章：${r.l1}`)
    .join("\n");
}
