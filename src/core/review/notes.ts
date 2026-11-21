import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { collectCandidates } from "../audit/sentenceFix.ts";
import { applyPatches, restoreChapters, evidenceIntroducedByPatch, proposePatches } from "../audit/patch.ts";
import { verifySingleIssue } from "../audit/fix.ts";
import { renderStateBlock } from "../state/state.ts";
import type { AuditIssue } from "../audit/audit.ts";
import type { JobProgress } from "../jobs/runner.ts";

export interface ReviewNote {
  id: string;
  projectId: string;
  chapterIdx: number;
  instruction: string;
  status: "located" | "fixing" | "fixed" | "partial" | "dismissed";
  createdAt: number;
  updatedAt: number;
}

export interface ReviewMatch {
  id: string;
  noteId: string;
  chapters: number[];
  evidence: { chapter: number; quote: string }[];
  description: string;
  suggestion: string;
  status: "open" | "applied" | "reverted" | "skipped" | "failed";
  result: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

type NoteRow = {
  id: string;
  project_id: string;
  chapter_idx: number;
  instruction: string;
  status: ReviewNote["status"];
  created_at: number;
  updated_at: number;
};

type MatchRow = {
  id: string;
  note_id: string;
  chapters_json: string;
  evidence_json: string;
  description: string;
  suggestion: string;
  status: ReviewMatch["status"];
  result_json: string;
  created_at: number;
  updated_at: number;
};

const locateSchema = z.object({
  // 模型常把 picks 写成 [0, 2] 这种纯编号数组，这里两种都收
  picks: z
    .array(
      z.union([
        z.number().int().min(0),
        z.object({
          id: z.union([z.number().int().min(0), z.string()]),
          why: z.string().max(160).optional(),
          suggestion: z.string().max(240).optional(),
        }),
      ]),
    )
    .max(6),
  summary: z.string().max(200).optional(),
});

const SYSTEM = [
  "你是长篇小说的定位编辑。用户会给一条人工意见和一批带编号的候选句。",
  "任务：只从候选句里挑出与这条意见直接相关的句子（通常 1–4 句）。",
  "要求：",
  "1. 只输出候选编号，不要编造候选之外的句子。",
  "2. 优先挑「与意见冲突最直接」的句子；同一处事实在多章出现时一并挑出。",
  "3. 如果候选里没有相关内容，输出空 picks，并在 summary 说明还需要看哪一章。",
  "4. 不要修改句子，不要给整段建议；suggestion 只写一句怎么改（可选）。",
].join("\n");

function toNote(r: NoteRow): ReviewNote {
  return {
    id: r.id,
    projectId: r.project_id,
    chapterIdx: r.chapter_idx,
    instruction: r.instruction,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toMatch(r: MatchRow): ReviewMatch {
  return {
    id: r.id,
    noteId: r.note_id,
    chapters: JSON.parse(r.chapters_json) as number[],
    evidence: JSON.parse(r.evidence_json) as { chapter: number; quote: string }[],
    description: r.description,
    suggestion: r.suggestion,
    status: r.status,
    result: JSON.parse(r.result_json || "{}") as Record<string, unknown>,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listReviewNotes(projectId: string, db: Db = ensureMigrated()): ReviewNote[] {
  const rows = db
    .prepare(`SELECT * FROM review_note WHERE project_id = ? ORDER BY created_at DESC LIMIT 50`)
    .all(projectId) as unknown as NoteRow[];
  return rows.map(toNote);
}

export function getReviewMatches(projectId: string, noteId: string, db: Db = ensureMigrated()): ReviewMatch[] {
  const rows = db
    .prepare(
      `SELECT m.* FROM review_match m JOIN review_note n ON n.id = m.note_id
        WHERE n.project_id = ? AND m.note_id = ? ORDER BY m.created_at ASC`,
    )
    .all(projectId, noteId) as unknown as MatchRow[];
  return rows.map(toMatch);
}

/** 建意见并立即定位（定位是只读的，不写正文） */
export async function createAndLocateNote(
  projectId: string,
  chapterIdx: number,
  instruction: string,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal } = {},
): Promise<{ note: ReviewNote; matches: ReviewMatch[] }> {
  const ch = db
    .prepare(`SELECT chapter_idx FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as { chapter_idx: number } | undefined;
  if (!ch) throw new Error(`第 ${chapterIdx} 章还没有正文`);
  const text = instruction.trim();
  if (text.length < 4) throw new Error("意见太短：至少写 4 个字");
  const id = `rn_${ulid()}`;
  const ts = now();
  db.prepare(
    `INSERT INTO review_note (id, project_id, chapter_idx, instruction, scope_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, '{}', 'located', ?, ?)`,
  ).run(id, projectId, chapterIdx, text, ts, ts);
  const note = toNote({
    id,
    project_id: projectId,
    chapter_idx: chapterIdx,
    instruction: text,
    status: "located",
    created_at: ts,
    updated_at: ts,
  });
  const matches = await locateNote(projectId, id, db, opts);
  return { note, matches };
}

/**
 * 跨章定位：取本章及前后各 2 章，把句子编号给模型挑。
 * 「支持多章同时定位」靠的是候选池覆盖相邻章，而不是让模型一次改多章。
 */
export async function locateNote(
  projectId: string,
  noteId: string,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal } = {},
): Promise<ReviewMatch[]> {
  const note = db.prepare(`SELECT * FROM review_note WHERE id = ? AND project_id = ?`).get(noteId, projectId) as
    | NoteRow
    | undefined;
  if (!note) throw new Error("意见不存在");
  const wanted: number[] = [];
  for (let d = -2; d <= 2; d++) {
    const idx = note.chapter_idx + d;
    if (idx < 1) continue;
    const row = db
      .prepare(`SELECT chapter_idx FROM chapter WHERE project_id = ? AND chapter_idx = ? AND word_count > 200`)
      .get(projectId, idx) as { chapter_idx: number } | undefined;
    if (row) wanted.push(idx);
  }
  wanted.sort((a, b) => a - b);
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx IN (${wanted.map(() => "?").join(",")})`,
    )
    .all(projectId, ...wanted) as unknown as { chapter_idx: number; content: string }[];
  const pseudo: AuditIssue = {
    severity: "error",
    type: "人工意见",
    chapters: [note.chapter_idx],
    description: note.instruction,
    suggestion: "",
    evidence: [],
    source: "manual",
    fingerprint: `review-${noteId}`,
  };
  const candidates = collectCandidates(pseudo, rows, 10);
  if (!candidates.length) return [];
  const cfg = requireLlm(db);
  const { value } = await callJson({
    cfg,
    schema: locateSchema,
    stage: `review.locate.${note.chapter_idx}`,
    maxTokens: 1200,
    temperature: 0.1,
    timeoutMs: 120_000,
    repairs: 1,
    signal: opts.signal,
    system: SYSTEM,
    user: [
      `【人工意见】${note.instruction}`,
      `【候选句】\n${candidates.map((c) => `#${c.id}（第${c.chapter}章）：${c.text}`).join("\n")}`,
    ].join("\n\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(
        `log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        projectId,
        `review.locate.${note.chapter_idx}`,
        cfg.model,
        u?.promptTokens ?? 0,
        u?.completionTokens ?? 0,
        u?.latencyMs ?? 0,
        Date.now(),
      );
    },
  });
  const ts = now();
  const out: ReviewMatch[] = [];
  for (const raw of value.picks) {
    const pick = typeof raw === "number" ? { id: raw as number, why: undefined, suggestion: undefined } : raw;
    const idx = typeof pick.id === "number" ? pick.id : Number(pick.id);
    const c = candidates[idx];
    if (!c) continue;
    const mid = `rm_${ulid()}`;
    const evidence = [{ chapter: c.chapter, quote: c.text }];
    db.prepare(
      `INSERT INTO review_match (id, note_id, chapters_json, evidence_json, description, suggestion, status, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', '{}', ?, ?)`,
    ).run(
      mid,
      noteId,
      JSON.stringify([c.chapter]),
      JSON.stringify(evidence),
      pick.why ?? note.instruction,
      pick.suggestion ?? "",
      ts,
      ts,
    );
    out.push({
      id: mid,
      noteId,
      chapters: [c.chapter],
      evidence,
      description: pick.why ?? note.instruction,
      suggestion: pick.suggestion ?? "",
      status: "open",
      result: {},
      createdAt: ts,
      updatedAt: ts,
    });
  }
  return out;
}

/** 对一条已定位的匹配执行定点修复：模型改 → 独立复检 → 不过就回滚 */
async function fixMatch(
  projectId: string,
  match: ReviewMatch,
  instruction: string,
  db: Db,
  signal: AbortSignal,
): Promise<{ ok: boolean; note: string }> {
  const issue: AuditIssue = {
    severity: "error",
    type: "人工意见",
    chapters: match.chapters,
    description: `${instruction}${match.description ? `（定位说明：${match.description}）` : ""}`,
    suggestion: match.suggestion,
    evidence: match.evidence,
    source: "manual",
    fingerprint: `manual-${match.id}`,
  };
  const target = match.chapters[match.chapters.length - 1]!;
  const res = await proposePatches(projectId, issue, db, {
    signal,
    authorityBlock: renderStateBlock(projectId, target, db),
  });
  if (!res.patches.length) return { ok: false, note: res.note ?? "模型没有给出可定位的修改" };
  const applied = applyPatches(projectId, res.patches, db, { note: "人工意见定点修复" });
  if (!applied.applied.length) {
    return { ok: false, note: applied.rejected.map((r) => `${r.find.slice(0, 20)}：${r.reason}`).join("；") || "补丁未通过校验" };
  }
  const verdict = await verifySingleIssue(projectId, issue, applied.applied[0]!.chapter, db, signal, applied.applied);
  if (verdict.newIssues.some((n) => evidenceIntroducedByPatch(applied, n))) {
    restoreChapters(projectId, applied, db);
    return { ok: false, note: "修改引入了新的矛盾，已回滚" };
  }
  if (!verdict.resolved) {
    restoreChapters(projectId, applied, db);
    return { ok: false, note: verdict.note ?? "复检认为问题仍在，已回滚" };
  }
  return { ok: true, note: verdict.note ?? "已修复并通过复检" };
}

export async function applyReviewNote(
  projectId: string,
  noteId: string,
  ctx: { setProgress?: (p: Partial<JobProgress>) => void; signal: AbortSignal },
  db: Db = ensureMigrated(),
): Promise<{ applied: number; failed: number; matches: ReviewMatch[] }> {
  const note = db.prepare(`SELECT * FROM review_note WHERE id = ? AND project_id = ?`).get(noteId, projectId) as
    | NoteRow
    | undefined;
  if (!note) throw new Error("意见不存在");
  const matches = getReviewMatches(projectId, noteId, db).filter((m) => m.status === "open");
  db.prepare(`UPDATE review_note SET status = 'fixing', updated_at = ? WHERE id = ?`).run(now(), noteId);
  let applied = 0;
  let failed = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    ctx.setProgress?.({
      message: `意见修复：第 ${m.chapters.join("/")} 章（${i + 1}/${matches.length}）`,
      done: i,
      total: matches.length,
    });
    try {
      const r = await fixMatch(projectId, m, note.instruction, db, ctx.signal);
      const status = r.ok ? "applied" : "failed";
      db.prepare(`UPDATE review_match SET status = ?, result_json = ?, updated_at = ? WHERE id = ?`).run(
        status,
        JSON.stringify({ note: r.note }),
        now(),
        m.id,
      );
      if (r.ok) applied += 1;
      else failed += 1;
    } catch (err) {
      failed += 1;
      db.prepare(`UPDATE review_match SET status = 'failed', result_json = ?, updated_at = ? WHERE id = ?`).run(
        JSON.stringify({ note: err instanceof Error ? err.message : String(err) }),
        now(),
        m.id,
      );
    }
  }
  const status = failed === 0 && applied > 0 ? "fixed" : applied > 0 ? "partial" : "located";
  db.prepare(`UPDATE review_note SET status = ?, updated_at = ? WHERE id = ?`).run(status, now(), noteId);
  return { applied, failed, matches: getReviewMatches(projectId, noteId, db) };
}

export function dismissReviewNote(projectId: string, noteId: string, db: Db = ensureMigrated()): void {
  db.prepare(`UPDATE review_note SET status = 'dismissed', updated_at = ? WHERE id = ? AND project_id = ?`).run(
    now(),
    noteId,
    projectId,
  );
}

/** 供 API 使用：一条意见的完整视图 */
export function getReviewNote(projectId: string, noteId: string, db: Db = ensureMigrated()) {
  const row = db.prepare(`SELECT * FROM review_note WHERE id = ? AND project_id = ?`).get(noteId, projectId) as
    | NoteRow
    | undefined;
  if (!row) return null;
  return { note: toNote(row), matches: getReviewMatches(projectId, noteId, db) };
}
