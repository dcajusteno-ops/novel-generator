import crypto from "node:crypto";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { applyPatches, type PatchProposal } from "../audit/patch.ts";
import { collectBalancePoints } from "../audit/ledgerChain.ts";
import { countOccurrences } from "../audit/locate.ts";
import { tokenizeNumbers } from "../audit/numericEdit.ts";

/**
 * L2：单一真相源 + 一次选边。
 *
 * 每条冲突链只需要人（或默认规则）裁决一次：把「第 N 章这个指标/物品是什么」
 * 写进 continuity_fact。之后所有修复轮次都以它为准，不再反复猜；
 * 同一问题也不会在下一轮以新的措辞重新出现。
 */

export type FactKind = "number" | "countdown" | "item" | "rank" | "location";

export interface LockedFact {
  id: string;
  kind: FactKind;
  key: string;
  chapterIdx: number;
  value: unknown;
  quote: string;
  note: string;
  createdAt: number;
}

const NUMERIC_KINDS: FactKind[] = ["number", "countdown"];

function rowToFact(r: Record<string, unknown>): LockedFact {
  let value: unknown = null;
  try {
    value = JSON.parse(String(r.value_json ?? "null"));
  } catch {
    value = r.value_json;
  }
  return {
    id: String(r.id),
    kind: r.kind as FactKind,
    key: String(r.key),
    chapterIdx: Number(r.chapter_idx),
    value,
    quote: String(r.quote ?? ""),
    note: String(r.note ?? ""),
    createdAt: Number(r.created_at ?? 0),
  };
}

export function listFacts(projectId: string, db: Db = ensureMigrated()): LockedFact[] {
  const rows = db
    .prepare(`SELECT * FROM continuity_fact WHERE project_id = ? ORDER BY kind, key`)
    .all(projectId) as unknown as Record<string, unknown>[];
  return rows.map(rowToFact);
}

/** 锁定一条事实；同一 kind+key 覆盖旧裁决 */
export function lockFact(
  projectId: string,
  input: { kind: FactKind; key: string; chapterIdx: number; value: unknown; quote?: string; note?: string },
  db: Db = ensureMigrated(),
): LockedFact {
  const key = input.key.trim();
  if (!key) throw new Error("事实 key 不能为空");
  if (!Number.isInteger(input.chapterIdx) || input.chapterIdx < 1) throw new Error("章节号不合法");
  const existing = db
    .prepare(`SELECT id FROM continuity_fact WHERE project_id = ? AND kind = ? AND key = ?`)
    .get(projectId, input.kind, key) as { id: string } | undefined;
  const id = existing?.id ?? crypto.randomUUID();
  const now = Date.now();
  if (existing) {
    db.prepare(
      `UPDATE continuity_fact SET chapter_idx = ?, value_json = ?, quote = ?, note = ?, created_at = ? WHERE id = ?`,
    ).run(input.chapterIdx, JSON.stringify(input.value ?? null), input.quote ?? "", input.note ?? "", now, id);
  } else {
    db.prepare(
      `INSERT INTO continuity_fact (id, project_id, kind, key, chapter_idx, value_json, quote, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, projectId, input.kind, key, input.chapterIdx, JSON.stringify(input.value ?? null), input.quote ?? "", input.note ?? "", now);
  }
  return rowToFact(
    db.prepare(`SELECT * FROM continuity_fact WHERE id = ?`).get(id) as unknown as Record<string, unknown>,
  );
}

export function unlockFact(projectId: string, kind: FactKind, key: string, db: Db = ensureMigrated()): boolean {
  const res = db.prepare(`DELETE FROM continuity_fact WHERE project_id = ? AND kind = ? AND key = ?`).run(projectId, kind, key);
  return Number(res.changes ?? 0) > 0;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function formatValue(value: number, raw: string, metric: string): string {
  if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(raw) || metric === "倒计时") {
    const sec = Math.max(0, Math.round(value));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return raw.split(":").length === 3 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }
  if (raw.includes(",")) return Math.round(value).toLocaleString("en-US");
  return String(Math.round(value * 100) / 100);
}

function valuePatch(projectId: string, metric: string, point: { chapter: number; quote: string; values: number[]; kind: string }, value: number, db: Db): PatchProposal | null {
  const row = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, point.chapter) as { content: string } | undefined;
  const content = row?.content ?? "";
  if (!content || countOccurrences(content, point.quote) !== 1) return null;
  const tokens = tokenizeNumbers(point.quote);
  if (!tokens.length) return null;
  const target = point.kind === "transition" ? tokens[tokens.length - 1]! : tokens[0]!;
  const formatted = formatValue(value, target.raw, metric);
  if (formatted === target.raw) return null;
  // tokenizeNumbers 的 start 是相对 quote 的偏移；直接按位置替换
  const replace = point.quote.slice(0, target.start) + formatted + point.quote.slice(target.start + target.raw.length);
  if (replace === point.quote) return null;
  return { chapter: point.chapter, find: point.quote, replace, reason: `连续性事实：${metric}` };
}

export interface ApplyFactsResult {
  applied: number;
  rejected: number;
  chapters: number[];
}

/** 把已锁定的数值事实写回正文（只改该章该指标的数值句） */
export function applyLockedFacts(projectId: string, db: Db = ensureMigrated()): ApplyFactsResult {
  const facts = listFacts(projectId, db).filter((f) => NUMERIC_KINDS.includes(f.kind));
  const out: ApplyFactsResult = { applied: 0, rejected: 0, chapters: [] };
  if (!facts.length) return out;
  for (const fact of facts) {
    const metric = fact.key.split(":")[0]!;
    const value = Number(fact.value);
    if (!Number.isFinite(value)) {
      out.rejected += 1;
      continue;
    }
    const points = collectBalancePoints(projectId, metric, db).filter((p) => p.chapter === fact.chapterIdx && p.kind !== "delta");
    const patches: PatchProposal[] = [];
    for (const p of points) {
      const cur = p.kind === "transition" ? p.values[p.values.length - 1] : p.values[0];
      if (cur == null || Math.abs(cur - value) < 0.01) continue;
      const patch = valuePatch(projectId, metric, p, value, db);
      if (patch) patches.push(patch);
      else out.rejected += 1;
    }
    if (!patches.length) continue;
    let res = applyPatches(projectId, patches, db);
    if (res.applied.length === 0 && patches.length > 1) {
      for (const p of patches) {
        const single = applyPatches(projectId, [p], db);
        out.applied += single.applied.length;
        out.rejected += single.rejected.length;
      }
    } else {
      out.applied += res.applied.length;
      out.rejected += res.rejected.length;
    }
    out.chapters.push(fact.chapterIdx);
  }
  out.chapters = [...new Set(out.chapters)].sort((a, b) => a - b);
  return out;
}

/** 已裁决的问题 id（用户点过「以这章为准」的），用于报告过滤与终态统计 */
export function getAdjudicated(projectId: string, db: Db = ensureMigrated()): string[] {
  const row = db
    .prepare(`SELECT value_json FROM app_config WHERE key = ?`)
    .get(`audit_adjudicated:${projectId}`) as { value_json?: string } | undefined;
  try {
    const v = row?.value_json ? JSON.parse(row.value_json) : [];
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function markAdjudicated(projectId: string, issueId: string, db: Db = ensureMigrated()): string[] {
  if (!issueId) return getAdjudicated(projectId, db);
  const ids = new Set(getAdjudicated(projectId, db));
  ids.add(issueId);
  const next = [...ids];
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(`audit_adjudicated:${projectId}`, JSON.stringify(next), Date.now());
  return next;
}
