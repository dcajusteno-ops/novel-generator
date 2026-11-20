import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { countOccurrences } from "./locate.ts";
import { applyPatches, type PatchProposal, type ApplyPatchesResult } from "./patch.ts";
import type { AuditIssue } from "./audit.ts";

/**
 * 句子级修补（定点修补的兜底）：模型常常「知道该改哪句，但复制 find 时差一个字」。
 * 这里由程序把可能相关的句子切出来编号，模型只回答「第几号 → 改成什么」，
 * 定位 100% 由程序完成，模型不再需要逐字复制原文。
 */

export interface Candidate {
  id: number;
  chapter: number;
  text: string;
}

const STOP = new Set("的了是在我她他它你们这那和有就都而及与把被为从到对向于之其所以因为如果但是然后一个".split(""));

function bigrams(s: string): Set<string> {
  const clean = s.replace(/[\s，。！？；：“”‘’（）【】…—、,.!?;:()[\]]/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 1 < clean.length; i++) {
    const g = clean.slice(i, i + 2);
    if (![...g].every((c) => STOP.has(c))) out.add(g);
  }
  return out;
}

function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const g of a) if (b.has(g)) n += 1;
  return n / Math.min(a.size, b.size);
}

interface Row {
  chapter_idx: number;
  content: string;
}

/** 切句并按与矛盾描述的相似度排序，取每章最相关的若干句 */
export function collectCandidates(issue: AuditIssue, rows: Row[], perChapter = 12): Candidate[] {
  const target = bigrams(
    `${issue.description} ${issue.suggestion ?? ""} ${(issue.evidence ?? []).map((e) => e.quote).join(" ")}`,
  );
  const out: Candidate[] = [];
  let id = 0;
  for (const row of rows) {
    const sentences = row.content.match(/[^。！？\n]{6,300}[。！？]?/g) ?? [];
    const scored = sentences
      .map((s) => {
        const text = s.trim();
        let score = overlap(bigrams(text), target);
        // 数值句优先：矛盾列表里一半以上是数字对不上
        if (/\d/.test(text)) score += 0.15;
        if ((issue.evidence ?? []).some((e) => e.quote && text.includes(e.quote))) score += 0.5;
        return { text, score };
      })
      .filter((s) => s.text.length >= 8)
      .sort((a, b) => b.score - a.score)
      .slice(0, perChapter);
    for (const s of scored) out.push({ id: id++, chapter: row.chapter_idx, text: s.text });
  }
  return out;
}

const pickSchema = z.object({
  picks: z
    .array(
      z.object({
        id: z.number().int().min(0),
        replace: z.string().min(1).max(400),
        reason: z.string().max(120).optional(),
      }),
    )
    .max(6),
  note: z.string().max(200).optional(),
});

const SYSTEM = [
  "你是这本书的修订编辑。下面给出若干「候选句」（带 #编号、所属章节），以及一条已确认的连续性矛盾。",
  "你只能修改候选句，不能新增句子、不能改未列出的内容。",
  "输出：需要修改的候选句 #编号，以及整句替换后的文字（保留原句里与矛盾无关的信息）。",
  "要求：",
  "1. 优先改最先出错的那一句，让后文不用动；确实需要两处一起改时最多 2 条。",
  "2. 涉及数值时，按【证据/矛盾】里给出的基准推算，不要凭空发明新数字。",
  "3. 修改后必须与后文能衔接；如果后文也列在候选里且确实冲突，可一并改。",
  "4. 如果这些候选句都不足以解决矛盾，输出空 picks，并在 note 里说明缺哪一句。",
  '【输出】{"picks":[{"id":3,"replace":"整句替换后的文字","reason":"为什么"}],"note":"可选"}',
].join("\n");

/**
 * 让模型从候选句里选并改写；定位失败不会发生（编号由程序映射回原文）。
 */
export async function fixIssueBySentence(
  projectId: string,
  issue: AuditIssue,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal; feedback?: string; authorityBlock?: string } = {},
): Promise<{ result: ApplyPatchesResult | null; note?: string; used: Candidate[] }> {
  const wanted = [...new Set(issue.chapters)].sort((a, b) => a - b);
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx IN (${wanted.map(() => "?").join(",")})`,
    )
    .all(projectId, ...wanted) as unknown as Row[];
  const candidates = collectCandidates(issue, rows);
  if (!candidates.length) return { result: null, note: "没有可用候选句", used: [] };

  const cfg = requireLlm(db);
  const { value } = await callJson({
    cfg,
    schema: pickSchema,
    stage: `audit.sentence.${wanted.join("-")}`,
    maxTokens: 2200,
    temperature: 0.1,
    timeoutMs: 180_000,
    repairs: 1,
    signal: opts.signal,
    system: SYSTEM,
    user: [
      `【矛盾】[${issue.type}] 涉及${wanted.map((n) => `第${n}章`).join("、")}`,
      issue.description,
      issue.suggestion ? `【建议】${issue.suggestion}` : "",
      `【证据】\n${(issue.evidence ?? []).map((e) => `第${e.chapter}章「${e.quote}」`).join("\n") || "（无）"}`,
      opts.authorityBlock ? `【状态卡基线】\n${opts.authorityBlock}` : "",
      opts.feedback ? `【上次失败原因】\n${opts.feedback}` : "",
      `【候选句】\n${candidates.map((c) => `#${c.id} 第${c.chapter}章：${c.text}`).join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(
        `log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        projectId,
        `audit.sentence.${wanted.join("-")}`,
        cfg.model,
        u?.promptTokens ?? 0,
        u?.completionTokens ?? 0,
        u?.latencyMs ?? 0,
        Date.now(),
      );
    },
  });

  if (!value.picks.length) return { result: null, note: value.note, used: [] };
  const patches: PatchProposal[] = [];
  for (const p of value.picks) {
    const c = candidates[p.id];
    if (!c) continue;
    if (countOccurrences(c.text, c.text) !== 1) continue;
    patches.push({ chapter: c.chapter, find: c.text, replace: p.replace, reason: p.reason ?? "句子级修补" });
  }
  if (!patches.length) return { result: null, note: value.note ?? "模型选中的句子不在候选里", used: [] };
  const result = applyPatches(projectId, patches, db);
  return { result, note: value.note, used: candidates };
}
