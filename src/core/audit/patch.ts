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
import { type AuditIssue } from "./audit.ts";
import { findAnchors, itemTimeline, numericIndex } from "./locate.ts";
import { pruneChapterVersions } from "../chapters/versions.ts";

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
        // find 允许整句/整段（系统提示常常是一整行【…】），replace 允许补一两句解释
        find: z.string().min(6).max(600),
        replace: z.string().max(1600),
        reason: z.string().max(120).optional(),
      }),
    )
    .max(8),
  note: z.string().max(300).optional(),
});

export type PatchPlan = z.infer<typeof patchSchema>;
export type PatchProposal = PatchPlan["patches"][number] & {
  /** 同一句在章内出现多次时，是否把所有出现位置一起替换（默认只认唯一匹配） */
  all?: boolean;
};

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
  "你是这本书的修订编辑，只做「最小定点替换」，不重写整章。",
  "给你一条已确认的连续性矛盾、涉及的章节正文、证据原句和数值索引。",
  "你的输出必须是若干条 patch：find 从正文逐字复制（含标点，6–600 字，可以是整句甚至一整行【…】系统提示），replace 是替换后的文字（可以为空串表示删除，也可以补一两句衔接说明）。",
  "硬性要求：",
  "1. find 在对应整章正文里必须只出现一次；直接复制正文/索引里的整句，不要跨段拼接、不要用省略号、不要自己改写标点。",
  "2. 只改与矛盾直接相关的数字/称呼/状态/句子；find 之外的任何文字都不要动。",
  "3. 如果矛盾需要补一句解释（例如某人为什么提前恢复、道具为什么还能用），就改写包含该事实的整句，并最多补两句交代原因，不要另起新场景。",
  "4. 数值矛盾先定基准（最早明确值 + 正文写明的增减 + 跨章数值序列），改与其他章冲突的一侧；如果两侧都错，按同一基准推算后一起改，保证前后能对上。",
  "5. 证据原句已确认在正文里：优先把证据原句（或其所在整句/整行）当成 find，再在 replace 中修正。",
  "6. 确实无法只靠替换一两句解决（需要调换事件顺序、删除整段剧情）时，输出 {\"patches\":[]}，并在 note 里写明卡在哪一句。",
  "7. 单次最多 8 条，同一章最多 4 条。",
  "8. 如果问题描述与正文不符（正文里根本没有这件事实），输出空 patches，并在 note 里写「正文未见该事实」，不要编造。",
  "9. 积分/余额/倒计时/阶位是跨章链：你改了某章的值后，若相邻章节因此对不上，必须把相邻章节里冲突的那句也一起改（可以多条 patch 跨章），保证整条链从早到晚自洽。",
  "10. 物品类先看【物品状态时间线】：哪一章的状态与后续用法冲突就改哪一章，并在同句补上「为什么还能用/为什么已失去」的交代，不要删掉后续剧情。",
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

/** 相邻章节只取数值句，作为跨章推算的基准，不进入可改范围 */
function neighborNumeric(issue: AuditIssue, db: Db, projectId: string): { chapter: number; lines: string[] }[] {
  const wanted = [...new Set(issue.chapters)];
  const lo = Math.min(...wanted) - 8;
  const hi = Math.max(...wanted) + 8;
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx BETWEEN ? AND ?
          AND chapter_idx NOT IN (${wanted.map(() => "?").join(",")})`,
    )
    .all(projectId, lo, hi, ...wanted) as unknown as { chapter_idx: number; content: string }[];
  return numericIndex(rows).filter((r) => r.lines.length > 0);
}

/** 物品状态卡时间线：让模型直接看到「第 5 章已碎、第 6 章还在用」 */
function itemTimelineBlock(issue: AuditIssue, db: Db, projectId: string): string {
  if (issue.type !== "物品") return "";
  const wanted = [...new Set(issue.chapters)];
  const lo = Math.max(1, Math.min(...wanted) - 3);
  const hi = Math.max(...wanted) + 3;
  const rows = db
    .prepare(
      `SELECT chapter_idx, state_json FROM chapter_state
        WHERE project_id = ? AND chapter_idx BETWEEN ? AND ? ORDER BY chapter_idx`,
    )
    .all(projectId, lo, hi) as unknown as { chapter_idx: number; state_json: string | null }[];
  const text = `${issue.description} ${issue.suggestion ?? ""} ${(issue.evidence ?? []).map((e) => e.quote).join(" ")}`;
  const traces = itemTimeline(rows, text);
  if (!traces.length) return "";
  return traces
    .map(
      (t) =>
        `${t.name}：${t.states
          .map((s) => `第${s.chapter}章 ${s.status}${s.holder ? `（${s.holder}持有）` : ""}`)
          .join(" → ")}`,
    )
    .join("\n");
}

/** 按章序排列的数值序列：余额/倒计时/阶位的连续性一目了然 */
function chainBlock(issue: AuditIssue, db: Db, projectId: string): string {
  const wanted = [...new Set(issue.chapters)];
  const lo = Math.min(...wanted) - 8;
  const hi = Math.max(...wanted) + 8;
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx BETWEEN ? AND ? ORDER BY chapter_idx`,
    )
    .all(projectId, lo, hi) as unknown as { chapter_idx: number; content: string }[];
  return numericIndex(rows)
    .map((r) => `第${r.chapter}章：${r.lines.slice(0, 6).join(" ｜ ")}`)
    .join("\n");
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

  // 涉及章节都尽量给全文：定位靠的是逐字复制，节选会让模型猜
  const body = rows
    .map((r) => `【第${r.chapter_idx}章正文】\n${r.content.slice(0, 20000)}`)
    .join("\n\n");

  const anchors = findAnchors(rows, issue);
  const anchorBlock = anchors.length
    ? anchors
        .map(
          (a) =>
            `第${a.chapter}章：「${a.quote}」\n  前文：…${a.before.trim().slice(-60)}\n  后文：${a.after.trim().slice(0, 60)}…`,
        )
        .join("\n")
    : "（无）";

  const index = numericIndex(rows);
  const indexBlock = index.length
    ? index
        .map((r) => `第${r.chapter}章：\n${r.lines.map((l) => `  - ${l}`).join("\n")}`)
        .join("\n")
    : "（无）";

  const neighbors = neighborNumeric(issue, db, projectId);
  const neighborBlock = neighbors.length
    ? neighbors.map((r) => `第${r.chapter}章：${r.lines.slice(0, 8).join(" ｜ ")}`).join("\n")
    : "";

  const chain = chainBlock(issue, db, projectId);
  const itemBlock = itemTimelineBlock(issue, db, projectId);

  const evidence = issue.evidence?.length
    ? issue.evidence.map((e) => `第${e.chapter}章「${e.quote}」`).join("\n")
    : "（无）";

  const cfg = requireLlm(db);
  const { value } = await callJson({
    cfg,
    schema: patchSchema,
    stage: `audit.patch.${issue.chapters.join("-")}`,
    maxTokens: 2600,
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
      `【证据锚点（已确认存在于正文，可直接整句复制作 find）】\n${anchorBlock}`,
      `【可改章节的数值/状态索引（find 直接照抄其中一行即可）】\n${indexBlock}`,
      chain ? `【跨章数值序列（按章序；余额/倒计时/阶位必须沿这条链保持一致）】\n${chain}` : "",
      itemBlock ? `【物品状态时间线（状态卡抽取，可直接定位在第几章出问题）】\n${itemBlock}` : "",
      neighborBlock ? `【相邻章节数值（只作推算基准，禁止修改）】\n${neighborBlock}` : "",
      opts.authorityBlock ? `【当前状态卡（数值/物品的权威口径）】\n${opts.authorityBlock}` : "",
      opts.feedback ? `【上次输出被拒的原因，请修正】\n${opts.feedback}` : "",
      "",
      body,
      "",
      "请输出最多 8 条最小替换补丁；find 必须逐字来自上面的正文或索引。",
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
    const seen = new Set<string>();
    for (const p of list) {
      const find = p.find;
      const dedupeKey = `${p.chapter}|${find}|${p.replace ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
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
      // 允许「这一句在章内重复了多次」时全部替换（如系统面板整行被重复写了两次）
      if (p.all && find.length >= 6) {
        const occ = occurrences(row.content, find);
        if (occ > 1) {
          let from = 0;
          for (let i = 0; i < occ; i++) {
            const at = row.content.indexOf(find, from);
            accepted.push({ ...p, start: at, end: at + find.length });
            from = at + find.length;
          }
          continue;
        }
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
      const gates = evaluateGates(metrics, buildGateContext(projectId, chapterIdx, db, { text: next }));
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
      try {
        pruneChapterVersions(projectId, chapterIdx, db);
      } catch {
        /* 版本清理失败不影响正文 */
      }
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
