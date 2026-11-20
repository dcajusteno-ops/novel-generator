import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { countCjk, computeMetrics } from "../quality/metrics.ts";
import { evaluateGates, judge } from "../quality/gates.ts";
import { buildGateContext } from "../quality/context.ts";
import { chapterExcerpt, type AuditIssue } from "./audit.ts";

/**
 * 定点修补：让模型只输出「原文片段 → 替换片段」，由程序校验后原地替换。
 *
 * 为什么不继续整章重写：一次重写要 5–10 分钟、输出整章、还会顺手改坏别处；
 * 数值/物品类的矛盾通常只需要改一两个数字或一句话。find 必须在章内唯一，
 * 找不到就拒收重试，绝不猜位置。
 */

const patchSchema = z.object({
  patches: z
    .array(
      z.object({
        chapter: z.number().int().min(1),
        find: z.string().min(6).max(240),
        replace: z.string().max(240),
        reason: z.string().max(120).optional(),
      }),
    )
    .max(4),
  note: z.string().max(200).optional(),
});

export type PatchPlan = z.infer<typeof patchSchema>;
export type PatchProposal = PatchPlan["patches"][number];

export interface RejectedPatch {
  chapter: number;
  find: string;
  reason: string;
}

export interface AppliedPatch extends PatchProposal {
  /** 替换发生在原章内的起止位置（半开区间），用于判断新问题是否由补丁引入 */
  start: number;
  end: number;
}

export interface ChapterSnapshot {
  chapterIdx: number;
  chapterId: string;
  content: string;
  status: string;
  wordCount: number;
  currentVersion: number;
}

export interface ApplyPatchesResult {
  applied: AppliedPatch[];
  rejected: RejectedPatch[];
  before: Map<number, ChapterSnapshot>;
  versionIds: string[];
  qualityIds: string[];
  wordDelta: Map<number, number>;
}

const SYSTEM = [
  "你是这本书的修订编辑，只做「最小定点替换」，不重写章节。",
  "给你一条已确认的连续性矛盾、涉及的章节正文和证据原句。",
  "你的输出必须是若干条 patch：find 从正文逐字复制（含标点，6–240 字），replace 是替换后的文字（可以为空串表示删除）。",
  "硬性要求：",
  "1. find 在对应整章正文里必须只出现一次；不要选高频词、不要跨段落拼接、不要用省略号。",
  "2. 只改与矛盾直接相关的数字/称呼/状态/句子，其余原文一个字都不要动。",
  "3. 不新增剧情、人物、物品、设定；不调整段落顺序；不改文风。",
  "4. 数值矛盾先定基准（最早明确值 + 正文写明的增减），通常只改错误的一侧，不要两边都改。",
  "5. 如果矛盾需要补写场景、调换事件顺序或大段重写才能解决，就输出 {\"patches\":[]} 并在 note 里说明原因。",
  "6. 单次最多 4 条，同一章最多 2 条。",
  "7. 优先以【证据原句】为锚：find 直接取证据原句，或截取其中 6–240 字的一段，照抄标点与数字格式（如 12,600、92万）。",
  "8. 证据原句里没有出现的句子，不要凭记忆补写；只有实在无法在原文里定位时才输出空 patches。",
  "只输出 JSON。",
  '【输出格式】{"patches":[{"chapter":18,"find":"原文片段","replace":"替换片段","reason":"一句话"}],"note":"可选"}',
].join("\n");

function pickChapters(issue: AuditIssue, db: Db, projectId: string): { chapter_idx: number; content: string }[] {
  const wanted = [...new Set(issue.chapters)].sort((a, b) => a - b);
  if (wanted.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx IN (${wanted.map(() => "?").join(",")})`,
    )
    .all(projectId, ...wanted) as unknown as { chapter_idx: number; content: string }[];
  return rows.filter((r) => (r.content ?? "").trim().length > 0);
}

/**
 * 生成补丁。失败（模型不配合/输出不合法）时返回空数组，由调用方决定重试或转人工。
 */
export async function proposePatches(
  projectId: string,
  issue: AuditIssue,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal; feedback?: string; authorityBlock?: string } = {},
): Promise<{ patches: PatchProposal[]; note?: string }> {
  const rows = pickChapters(issue, db, projectId);
  if (rows.length === 0) return { patches: [], note: "涉及的章节没有正文" };

  const full = rows.length <= 2;
  const body = rows
    .map(
      (r) =>
        `【第${r.chapter_idx}章正文${full ? "" : "节选"}】\n${
          full ? r.content.slice(0, 15000) : chapterExcerpt(r.content, 1500, 900)
        }`,
    )
    .join("\n\n");

  const evidence = issue.evidence?.length
    ? issue.evidence.map((e) => `第${e.chapter}章「${e.quote}」`).join("\n")
    : "（无）";

  const cfg = requireLlm(db);
  const { value } = await callJson({
    cfg,
    schema: patchSchema,
    stage: `audit.patch.${issue.chapters.join("-")}`,
    maxTokens: 1800,
    temperature: 0.1,
    timeoutMs: 180_000,
    repairs: 1,
    signal: opts.signal,
    system: SYSTEM,
    user: [
      `【矛盾】[${issue.type}] 涉及${issue.chapters.map((n) => `第${n}章`).join("、")}`,
      issue.description,
      issue.suggestion ? `【建议改法】${issue.suggestion}` : "",
      `【证据原句】\n${evidence}`,
      opts.authorityBlock ? `【当前状态卡（数值/物品的权威口径）】\n${opts.authorityBlock}` : "",
      opts.feedback ? `【上次输出被拒的原因，请修正】\n${opts.feedback}` : "",
      "",
      body,
      "",
      "请输出最多 4 条最小替换补丁。",
    ]
      .filter(Boolean)
      .join("\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(
        ulid(),
        projectId,
        `audit.patch.${issue.chapters.join("-")}`,
        u.model,
        u.promptTokens,
        u.completionTokens,
        u.latencyMs,
        now(),
      );
    },
  });

  return { patches: value.patches, note: value.note };
}

function occurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let at = hay.indexOf(needle);
  while (at >= 0) {
    n += 1;
    at = hay.indexOf(needle, at + needle.length);
    if (n > 1) break;
  }
  return n;
}

/** 引号/空白在不同输入法下经常不一致，逐字匹配失败时退一步做归一化匹配 */
function normChar(ch: string): string {
  if (ch === "“" || ch === "”" || ch === "„" || ch === "‟" || ch === "〝" || ch === "〞" || ch === "＂") return '"';
  if (ch === "‘" || ch === "’" || ch === "‚" || ch === "‛" || ch === "＇") return "'";
  return ch;
}

function normalizeWithMap(s: string): { text: string; map: number[] } {
  let text = "";
  const map: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (/\s/.test(ch)) continue;
    text += normChar(ch);
    map.push(i);
  }
  return { text, map };
}

/**
 * 定位要替换的片段：先逐字匹配，失败再按「去空白 + 引号归一」匹配。
 * 归一化只用于定位，真正写入的仍是 replace，不会动到 find 之外的文字。
 */
function locateFind(content: string, find: string): { start: number; end: number } | { reason: string } {
  const exact = occurrences(content, find);
  if (exact === 1) {
    const start = content.indexOf(find);
    return { start, end: start + find.length };
  }
  if (exact > 1) return { reason: "find 在正文中出现多次，不唯一" };

  const hay = normalizeWithMap(content);
  const needle = normalizeWithMap(find);
  if (needle.text.length < 6) return { reason: "find 归一化后太短，无法唯一定位" };
  const at = hay.text.indexOf(needle.text);
  if (at < 0) return { reason: "find 在正文中找不到（必须逐字复制）" };
  if (hay.text.indexOf(needle.text, at + 1) >= 0) return { reason: "find 归一化后出现多次，不唯一" };
  const start = hay.map[at];
  const end = hay.map[at + needle.text.length - 1] + 1;
  return { start, end };
}

/**
 * 校验并应用补丁：唯一匹配才替换；任一补丁校验失败则整组不应用（避免只改半套）。
 * 整批写在一个事务里；返回修改前的快照，供复检失败时回滚。
 */
export function applyPatches(
  projectId: string,
  patches: PatchProposal[],
  db: Db = ensureMigrated(),
  opts: { note?: string } = {},
): ApplyPatchesResult {
  const result: ApplyPatchesResult = {
    applied: [],
    rejected: [],
    before: new Map(),
    versionIds: [],
    qualityIds: [],
    wordDelta: new Map(),
  };

  const byChapter = new Map<number, PatchProposal[]>();
  for (const p of patches) byChapter.set(p.chapter, [...(byChapter.get(p.chapter) ?? []), p]);

  type Plan = { chapterIdx: number; before: ChapterSnapshot; accepted: AppliedPatch[]; next: string; cjk: number };
  const plans: Plan[] = [];
  let rejectedAny = false;

  for (const [chapterIdx, list] of byChapter) {
    const row = db
      .prepare(`SELECT id, content, status, word_count, current_version FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapterIdx) as unknown as
      | { id: string; content: string; status: string; word_count: number; current_version: number }
      | undefined;
    if (!row?.content) {
      for (const p of list) result.rejected.push({ chapter: p.chapter, find: p.find, reason: "章节不存在" });
      rejectedAny = true;
      continue;
    }

    const before: ChapterSnapshot = {
      chapterIdx,
      chapterId: row.id,
      content: row.content,
      status: row.status,
      wordCount: row.word_count,
      currentVersion: row.current_version,
    };

    // 先按原文校验并定位，再倒序替换，避免前面的替换挪动后面的下标
    const accepted: AppliedPatch[] = [];
    for (const p of list) {
      const find = p.find;
      const replace = p.replace ?? "";
      if (find.length < 6) {
        result.rejected.push({ chapter: chapterIdx, find, reason: "find 太短（<6 字），无法唯一定位" });
        rejectedAny = true;
        continue;
      }
      if (find === replace) {
        result.rejected.push({ chapter: chapterIdx, find, reason: "find 与 replace 相同，没有改动" });
        rejectedAny = true;
        continue;
      }
      const n = locateFind(row.content, find);
      if ("reason" in n) {
        result.rejected.push({ chapter: chapterIdx, find, reason: n.reason });
        rejectedAny = true;
        continue;
      }
      accepted.push({ ...p, start: n.start, end: n.end });
    }

    if (accepted.length === 0) continue;

    // 同一章内两条补丁范围重叠时，替换会互相破坏，整章拒收更安全
    const sorted = [...accepted].sort((a, b) => a.start - b.start);
    const overlapped = sorted.some((p, i) => i > 0 && p.start < sorted[i - 1].end);
    if (overlapped) {
      for (const p of accepted) {
        result.rejected.push({ chapter: chapterIdx, find: p.find, reason: "补丁范围重叠，整章未应用" });
      }
      rejectedAny = true;
      continue;
    }

    let next = row.content;
    for (const p of [...accepted].sort((a, b) => b.start - a.start)) {
      next = next.slice(0, p.start) + (p.replace ?? "") + next.slice(p.end);
    }
    const cjk = countCjk(next);
    if (cjk < 300) {
      for (const p of accepted) result.rejected.push({ chapter: chapterIdx, find: p.find, reason: "替换后正文过短（<300 字）" });
      rejectedAny = true;
      continue;
    }

    plans.push({ chapterIdx, before, accepted, next, cjk });
  }

  if (rejectedAny || plans.length === 0) {
    for (const plan of plans) {
      for (const p of plan.accepted) {
        result.rejected.push({ chapter: plan.chapterIdx, find: p.find, reason: "同组其他补丁未通过校验，整组未应用" });
      }
    }
    return result;
  }

  for (const plan of plans) {
    result.before.set(plan.chapterIdx, plan.before);
    result.applied.push(...plan.accepted);
    result.wordDelta.set(plan.chapterIdx, plan.cjk - plan.before.wordCount);
  }

  if (result.applied.length === 0) return result;

  const t = Date.now();
  tx(db, () => {
    const upd = db.prepare(
      `UPDATE chapter SET content = ?, word_count = ?, status = 'needs_review', current_version = ?,
              quality_json = ?, updated_at = ? WHERE id = ?`,
    );
    const insV = db.prepare(
      `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
    );
    const insQ = db.prepare(
      `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'manual', ?)`,
    );

    for (const [chapterIdx] of result.before) {
      const mine = result.applied.filter((p) => p.chapter === chapterIdx).sort((a, b) => a.start - b.start);
      const snap = result.before.get(chapterIdx)!;
      let next = snap.content;
      for (const p of [...mine].sort((a, b) => b.start - a.start)) {
        next = next.slice(0, p.start) + (p.replace ?? "") + next.slice(p.end);
      }
      const cjk = countCjk(next);
      const metrics = computeMetrics(next);
      const gates = evaluateGates(metrics, buildGateContext(projectId, chapterIdx, db));
      const verdict = judge(gates);
      const version = snap.currentVersion + 1;
      const qid = ulid();
      const vid = ulid();
      result.versionIds.push(vid);
      result.qualityIds.push(qid);

      upd.run(
        next,
        cjk,
        version,
        JSON.stringify({ verdict: verdict.verdict, errors: verdict.errors.length, warns: verdict.warns.length }),
        t,
        snap.chapterId,
      );
      insV.run(
        vid,
        snap.chapterId,
        version,
        next,
        cjk,
        opts.note ?? `定点修复：${mine.map((p) => p.reason || p.find.slice(0, 12)).join("；")}`,
        t,
      );
      insQ.run(
        qid,
        projectId,
        snap.chapterId,
        version,
        JSON.stringify({
          cjk: metrics.cjk,
          paraCount: metrics.paraCount,
          dialogRatio: metrics.dialogRatio,
          dialogCharRatio: metrics.dialogCharRatio,
          avgSentLen: metrics.avgSentLen,
          aiTotal: metrics.aiTotal,
          aiHits: metrics.aiHits.slice(0, 10),
          longParagraphs: metrics.longParagraphs,
          tailSignals: metrics.tailSignals,
        }),
        JSON.stringify(gates),
        verdict.verdict,
        t,
      );
    }
  });

  return result;
}

/** 回滚一批补丁：恢复正文/状态，删掉这批补丁产生的版本与质量记录 */
export function restoreChapters(projectId: string, res: ApplyPatchesResult, db: Db = ensureMigrated()): void {
  if (res.before.size === 0) return;
  tx(db, () => {
    const upd = db.prepare(
      `UPDATE chapter SET content = ?, word_count = ?, status = ?, current_version = ?, updated_at = ? WHERE id = ?`,
    );
    const delV = db.prepare(`DELETE FROM chapter_version WHERE id = ?`);
    const delQ = db.prepare(`DELETE FROM chapter_quality WHERE id = ?`);
    const t = Date.now();
    for (const [, snap] of res.before) {
      upd.run(snap.content, snap.wordCount, snap.status, snap.currentVersion, t, snap.chapterId);
    }
    for (const id of res.versionIds) delV.run(id);
    for (const id of res.qualityIds) delQ.run(id);
  });
  void projectId;
}

/**
 * 新问题是否由补丁引入：新问题的证据原句只出现在修订后的正文里，
 * 说明它是这次替换产生的新文字，而不是原文里本来就有的矛盾。
 */
export function evidenceIntroducedByPatch(res: ApplyPatchesResult, issue: AuditIssue): boolean {
  if (!issue.evidence?.length) return false;
  for (const ev of issue.evidence) {
    const before = res.before.get(ev.chapter);
    if (!before) continue;
    const quote = ev.quote.trim();
    if (!quote) continue;
    if (!before.content.includes(quote)) return true;
  }
  return false;
}
