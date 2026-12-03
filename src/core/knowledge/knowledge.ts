import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { indexDoc, removeDoc, searchDocs } from "../db/fts.ts";
import { now, ulid } from "../util/id.ts";

/**
 * 小说知识库：项目级的「设定资料层」。
 *
 * 与既有表的分工：
 * - setting_entry / character / story_fact 由总览、大纲自动生成，用户不方便逐条编辑；
 * - kb_entry 是统一、可编辑、可检索、可注入写作上下文的词条，支持别名、标签、关系与章节引用；
 * - 两者之间用确定性 sync 打通（角色 / 设定 / 全书事实 / 伏笔 / 契约 → 词条），不互相写回。
 *
 * 设计原则：
 * 1. 同一项目内「同类型 + 同名词条」唯一；不同类可以同名（人物青云与宗门青云）。
 * 2. 别名不强制唯一而是给出冲突提示：写作用的是「名字/别名」这一层证据，冲突要让人看见。
 * 3. 检索复用 search_doc 的中文 bigram FTS（doc_kind = knowledge），不另造索引。
 * 4. 上下文注入只取「本章会用到」的词条，按字数预算裁剪，绝不整库塞进 prompt。
 */

export const KB_KINDS = [
  "character",
  "location",
  "faction",
  "item",
  "power",
  "term",
  "event",
  "rule",
  "other",
] as const;
export type KbKind = (typeof KB_KINDS)[number];

export const KB_STATUSES = ["canon", "draft", "archived"] as const;
export type KbStatus = (typeof KB_STATUSES)[number];

export const KB_SOURCES = ["manual", "outline", "chapter", "sync", "import"] as const;
export type KbSource = (typeof KB_SOURCES)[number];

export const KB_RELATION_KINDS = [
  "ally",
  "rival",
  "family",
  "belongs",
  "owns",
  "located",
  "causes",
  "knows",
  "other",
] as const;
export type KbRelationKind = (typeof KB_RELATION_KINDS)[number];

export const KB_KIND_LABEL: Record<KbKind, string> = {
  character: "人物",
  location: "地点",
  faction: "势力",
  item: "物品",
  power: "力量体系",
  term: "术语",
  event: "事件",
  rule: "规则",
  other: "其他",
};

export const KB_STATUS_LABEL: Record<KbStatus, string> = {
  canon: "正史",
  draft: "草稿",
  archived: "已归档",
};

export const KB_SOURCE_LABEL: Record<KbSource, string> = {
  manual: "手写",
  outline: "大纲",
  chapter: "正文",
  sync: "同步",
  import: "导入",
};

export const KB_RELATION_LABEL: Record<KbRelationKind, string> = {
  ally: "盟友",
  rival: "敌对",
  family: "亲属",
  belongs: "属于",
  owns: "拥有",
  located: "位于",
  causes: "导致",
  knows: "知晓",
  other: "其他",
};

const ROLE_LABEL: Record<string, string> = {
  protagonist: "主角",
  deuteragonist: "重要配角",
  antagonist: "反派",
  supporting: "配角",
  minor: "龙套",
};

const KIND_ORDER: Record<KbKind, number> = {
  character: 0,
  faction: 1,
  location: 2,
  item: 3,
  power: 4,
  term: 5,
  event: 6,
  rule: 7,
  other: 8,
};

export class KbError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "KbError";
    this.code = code;
  }
}

export interface KbEntry {
  id: string;
  projectId: string;
  kind: KbKind;
  name: string;
  aliases: string[];
  summary: string;
  detail: string;
  tags: string[];
  status: KbStatus;
  importance: number;
  locked: boolean;
  firstChapter: number | null;
  source: KbSource;
  sourceRef: string | null;
  createdAt: number;
  updatedAt: number;
  /** 出现过该词条的章节数 */
  mentionChapters: number;
  /** 全章累计出现次数 */
  mentionTotal: number;
}

export interface KbEntryInput {
  kind: KbKind;
  name: string;
  aliases?: string[];
  summary?: string;
  detail?: string;
  tags?: string[];
  status?: KbStatus;
  importance?: number;
  locked?: boolean;
  firstChapter?: number | null;
  source?: KbSource;
  sourceRef?: string | null;
}

export interface KbRelationView {
  id: string;
  projectId: string;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  kind: KbRelationKind;
  note: string;
  createdAt: number;
}

export interface KbMentionView {
  chapterIdx: number;
  count: number;
  firstQuote: string;
}

export interface KbConflict {
  type: "alias_shared" | "alias_vs_name";
  term: string;
  entries: { id: string; name: string; kind: KbKind }[];
}

export interface KbStats {
  total: number;
  byKind: Record<string, number>;
  byStatus: Record<string, number>;
  relations: number;
  mentionedEntries: number;
  mentionedChapters: number;
  conflicts: number;
}

interface KbRow {
  id: string;
  project_id: string;
  kind: string;
  name: string;
  aliases_json: string;
  summary: string;
  detail: string;
  tags_json: string;
  status: string;
  importance: number;
  locked: number;
  first_chapter: number | null;
  source: string;
  source_ref: string | null;
  created_at: number;
  updated_at: number;
  mention_chapters?: number;
  mention_total?: number;
}

const SELECT_ENTRY = `SELECT e.*,
  (SELECT count(*) FROM kb_mention m WHERE m.entry_id = e.id) AS mention_chapters,
  (SELECT coalesce(sum(m.count), 0) FROM kb_mention m WHERE m.entry_id = e.id) AS mention_total
  FROM kb_entry e`;

function parseStrArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
  } catch {
    return [];
  }
}

function normalizeTerm(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function keyOf(s: string): string {
  return normalizeTerm(s).toLowerCase();
}

function normalizeTerms(list: string[] | undefined, name: string): string[] {
  const seen = new Set<string>([keyOf(name)]);
  const out: string[] = [];
  for (const raw of list ?? []) {
    if (typeof raw !== "string") continue;
    const t = normalizeTerm(raw).slice(0, 40);
    if (!t) continue;
    const k = keyOf(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= 20) break;
  }
  return out;
}

function clampImportance(n: number | undefined): number {
  const v = Math.round(Number(n ?? 3));
  if (!Number.isFinite(v)) return 3;
  return Math.min(5, Math.max(1, v));
}

function ensureKind(kind: string): KbKind {
  if (!(KB_KINDS as readonly string[]).includes(kind)) {
    throw new KbError("KB_BAD_KIND", `未知的词条类型：${kind}`);
  }
  return kind as KbKind;
}

function ensureStatus(status: string | undefined): KbStatus {
  if (!status) return "canon";
  if (!(KB_STATUSES as readonly string[]).includes(status)) {
    throw new KbError("KB_BAD_STATUS", `未知的词条状态：${status}`);
  }
  return status as KbStatus;
}

function ensureRelationKind(kind: string): KbRelationKind {
  if (!(KB_RELATION_KINDS as readonly string[]).includes(kind)) {
    throw new KbError("KB_BAD_RELATION", `未知的关系类型：${kind}`);
  }
  return kind as KbRelationKind;
}

function rowToEntry(row: KbRow): KbEntry {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: ensureKind(row.kind),
    name: row.name,
    aliases: parseStrArray(row.aliases_json),
    summary: row.summary,
    detail: row.detail,
    tags: parseStrArray(row.tags_json),
    status: ensureStatus(row.status),
    importance: clampImportance(row.importance),
    locked: row.locked === 1,
    firstChapter: row.first_chapter ?? null,
    source: (KB_SOURCES as readonly string[]).includes(row.source) ? (row.source as KbSource) : "manual",
    sourceRef: row.source_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mentionChapters: Number(row.mention_chapters ?? 0),
    mentionTotal: Number(row.mention_total ?? 0),
  };
}

function entrySearchText(e: {
  name: string;
  aliases: string[];
  summary: string;
  detail: string;
  tags: string[];
  kind: KbKind;
}): string {
  return [e.name, e.aliases.join(" "), e.summary, e.detail, e.tags.join(" "), KB_KIND_LABEL[e.kind]]
    .filter(Boolean)
    .join("\n");
}

function reindexEntry(projectId: string, id: string, db: Db): void {
  const row = db
    .prepare(`SELECT name, kind, aliases_json, summary, detail, tags_json FROM kb_entry WHERE id = ? AND project_id = ?`)
    .get(id, projectId) as unknown as
    | { name: string; kind: string; aliases_json: string; summary: string; detail: string; tags_json: string }
    | undefined;
  if (!row) {
    removeDoc(db, projectId, "knowledge", id);
    return;
  }
  const kind = ensureKind(row.kind);
  indexDoc(db, {
    projectId,
    docKind: "knowledge",
    refId: id,
    title: row.name,
    text: entrySearchText({
      name: row.name,
      aliases: parseStrArray(row.aliases_json),
      summary: row.summary,
      detail: row.detail,
      tags: parseStrArray(row.tags_json),
      kind,
    }),
  });
}

function findByKindName(projectId: string, kind: KbKind, name: string, db: Db): KbRow | undefined {
  return db
    .prepare(`${SELECT_ENTRY} WHERE e.project_id = ? AND e.kind = ? AND e.name = ?`)
    .get(projectId, kind, name) as unknown as KbRow | undefined;
}

function aliasConflicts(
  projectId: string,
  kind: KbKind,
  name: string,
  aliases: string[],
  excludeId: string | undefined,
  db: Db,
): string[] {
  if (!aliases.length) return [];
  const rows = db
    .prepare(`SELECT id, kind, name, aliases_json FROM kb_entry WHERE project_id = ?`)
    .all(projectId) as unknown as { id: string; kind: string; name: string; aliases_json: string }[];
  const warnings: string[] = [];
  for (const term of aliases) {
    const k = keyOf(term);
    for (const r of rows) {
      if (r.id === excludeId) continue;
      const names = [r.name, ...parseStrArray(r.aliases_json)];
      if (!names.some((n) => keyOf(n) === k)) continue;
      warnings.push(
        `别名「${term}」和${KB_KIND_LABEL[ensureKind(r.kind)]}「${r.name}」重名，正文里会被读者当成同一个人/物`,
      );
      break;
    }
  }
  return warnings;
}

export interface KbListOptions {
  kind?: KbKind | "all";
  status?: KbStatus | "all";
  q?: string;
  limit?: number;
  offset?: number;
}

/** 列出词条；带 q 时走 FTS，按相关度排序，否则按重要度/更新时间 */
export function listEntries(projectId: string, db: Db = ensureMigrated(), opts: KbListOptions = {}): KbEntry[] {
  const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? 300)));
  const q = (opts.q ?? "").trim();
  if (q) {
    const hits = searchDocs(db, projectId, q, Math.max(limit * 2, 30)).filter((h) => h.docKind === "knowledge");
    const ids = hits.map((h) => h.refId);
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(`${SELECT_ENTRY} WHERE e.project_id = ? AND e.id IN (${placeholders})`)
      .all(projectId, ...ids) as unknown as KbRow[];
    const byId = new Map(rows.map((r) => [r.id, rowToEntry(r)]));
    let out = ids.map((id) => byId.get(id)).filter((e): e is KbEntry => Boolean(e));
    if (opts.kind && opts.kind !== "all") out = out.filter((e) => e.kind === opts.kind);
    if (opts.status && opts.status !== "all") out = out.filter((e) => e.status === opts.status);
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    return out.slice(offset, offset + limit);
  }

  const where: string[] = ["e.project_id = ?"];
  const args: (string | number)[] = [projectId];
  if (opts.kind && opts.kind !== "all") {
    where.push("e.kind = ?");
    args.push(opts.kind);
  }
  if (opts.status && opts.status !== "all") {
    where.push("e.status = ?");
    args.push(opts.status);
  }
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const rows = db
    .prepare(`${SELECT_ENTRY} WHERE ${where.join(" AND ")} ORDER BY e.importance DESC, e.kind, e.updated_at DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset) as unknown as KbRow[];
  return rows.map(rowToEntry);
}

/** 列表总数（分页用）；带 q 时按同一套过滤后计数 */
export function countEntries(projectId: string, db: Db = ensureMigrated(), opts: KbListOptions = {}): number {
  const q = (opts.q ?? "").trim();
  if (q) {
    const hits = searchDocs(db, projectId, q, 500).filter((h) => h.docKind === "knowledge");
    if (!hits.length) return 0;
    const ids = hits.map((h) => h.refId);
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(`${SELECT_ENTRY} WHERE e.project_id = ? AND e.id IN (${placeholders})`)
      .all(projectId, ...ids) as unknown as KbRow[];
    return rows
      .map(rowToEntry)
      .filter((e) => (!opts.kind || opts.kind === "all" || e.kind === opts.kind) && (!opts.status || opts.status === "all" || e.status === opts.status))
      .length;
  }
  const where: string[] = ["project_id = ?"];
  const args: (string | number)[] = [projectId];
  if (opts.kind && opts.kind !== "all") {
    where.push("kind = ?");
    args.push(opts.kind);
  }
  if (opts.status && opts.status !== "all") {
    where.push("status = ?");
    args.push(opts.status);
  }
  const row = db.prepare(`SELECT COUNT(*) AS c FROM kb_entry WHERE ${where.join(" AND ")}`).get(...args) as unknown as { c: number };
  return row.c;
}

export function getEntry(projectId: string, entryId: string, db: Db = ensureMigrated()): KbEntry | null {
  const row = db
    .prepare(`${SELECT_ENTRY} WHERE e.project_id = ? AND e.id = ?`)
    .get(projectId, entryId) as unknown as KbRow | undefined;
  return row ? rowToEntry(row) : null;
}

/** 用名字或别名找词条（正文抽取、关系校验用） */
export function findEntryByTerm(projectId: string, term: string, db: Db = ensureMigrated()): KbEntry[] {
  const t = keyOf(term);
  if (!t) return [];
  const rows = db
    .prepare(`${SELECT_ENTRY} WHERE e.project_id = ? AND (lower(e.name) = ? OR e.aliases_json LIKE ?)`)
    .all(projectId, t, `%${term.replace(/[%_\\]/g, "\\$&")}%`) as unknown as KbRow[];
  return rows.map(rowToEntry).filter((e) => keyOf(e.name) === t || e.aliases.some((a) => keyOf(a) === t));
}

export function createEntry(
  projectId: string,
  input: KbEntryInput,
  db: Db = ensureMigrated(),
): { entry: KbEntry; warnings: string[] } {
  const kind = ensureKind(input.kind);
  const name = normalizeTerm(input.name ?? "").slice(0, 60);
  if (!name) throw new KbError("KB_BAD_NAME", "词条名不能为空");
  const aliases = normalizeTerms(input.aliases, name);
  const status = ensureStatus(input.status);
  const existing = findByKindName(projectId, kind, name, db);
  if (existing) throw new KbError("KB_DUPLICATE", `已经有同名${KB_KIND_LABEL[kind]}词条「${name}」`);
  const warnings = aliasConflicts(projectId, kind, name, aliases, undefined, db);

  const id = ulid();
  const ts = now();
  db.prepare(
    `INSERT INTO kb_entry
       (id, project_id, kind, name, aliases_json, summary, detail, tags_json, status, importance, locked,
        first_chapter, source, source_ref, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    projectId,
    kind,
    name,
    JSON.stringify(aliases),
    (input.summary ?? "").slice(0, 800),
    (input.detail ?? "").slice(0, 20000),
    JSON.stringify((input.tags ?? []).map((t) => normalizeTerm(t).slice(0, 20)).filter(Boolean).slice(0, 12)),
    status,
    clampImportance(input.importance),
    input.locked ? 1 : 0,
    input.firstChapter ?? null,
    input.source ?? "manual",
    input.sourceRef ?? null,
    ts,
    ts,
  );
  reindexEntry(projectId, id, db);
  const entry = getEntry(projectId, id, db);
  if (!entry) throw new KbError("KB_INTERNAL", "词条写入失败");
  return { entry, warnings };
}

export function updateEntry(
  projectId: string,
  entryId: string,
  patch: Partial<KbEntryInput>,
  db: Db = ensureMigrated(),
): { entry: KbEntry; warnings: string[] } {
  const before = getEntry(projectId, entryId, db);
  if (!before) throw new KbError("KB_NOT_FOUND", "词条不存在");

  const kind = patch.kind ? ensureKind(patch.kind) : before.kind;
  const name = patch.name !== undefined ? normalizeTerm(patch.name).slice(0, 60) : before.name;
  if (!name) throw new KbError("KB_BAD_NAME", "词条名不能为空");
  const aliases = patch.aliases !== undefined ? normalizeTerms(patch.aliases, name) : before.aliases;
  const summary = patch.summary !== undefined ? patch.summary.slice(0, 800) : before.summary;
  const detail = patch.detail !== undefined ? patch.detail.slice(0, 20000) : before.detail;
  const tags =
    patch.tags !== undefined
      ? patch.tags.map((t) => normalizeTerm(t).slice(0, 20)).filter(Boolean).slice(0, 12)
      : before.tags;
  const status = patch.status !== undefined ? ensureStatus(patch.status) : before.status;
  const importance = patch.importance !== undefined ? clampImportance(patch.importance) : before.importance;
  const locked = patch.locked !== undefined ? Boolean(patch.locked) : before.locked;
  const firstChapter = patch.firstChapter !== undefined ? patch.firstChapter : before.firstChapter;

  if (name !== before.name || kind !== before.kind) {
    const dup = findByKindName(projectId, kind, name, db);
    if (dup && dup.id !== entryId) {
      throw new KbError("KB_DUPLICATE", `已经有同名${KB_KIND_LABEL[kind]}词条「${name}」`);
    }
  }
  const warnings = aliasConflicts(projectId, kind, name, aliases, entryId, db);

  db.prepare(
    `UPDATE kb_entry
        SET kind = ?, name = ?, aliases_json = ?, summary = ?, detail = ?, tags_json = ?,
            status = ?, importance = ?, locked = ?, first_chapter = ?, updated_at = ?
      WHERE id = ? AND project_id = ?`,
  ).run(
    kind,
    name,
    JSON.stringify(aliases),
    summary,
    detail,
    JSON.stringify(tags),
    status,
    importance,
    locked ? 1 : 0,
    firstChapter,
    now(),
    entryId,
    projectId,
  );
  reindexEntry(projectId, entryId, db);
  const entry = getEntry(projectId, entryId, db);
  if (!entry) throw new KbError("KB_INTERNAL", "词条更新失败");
  return { entry, warnings };
}

export function deleteEntry(projectId: string, entryId: string, db: Db = ensureMigrated()): boolean {
  const res = db.prepare(`DELETE FROM kb_entry WHERE id = ? AND project_id = ?`).run(entryId, projectId);
  removeDoc(db, projectId, "knowledge", entryId);
  return Number(res.changes) > 0;
}

export function listRelations(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: { entryId?: string } = {},
): (KbRelationView & { direction?: "out" | "in" })[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.project_id, r.from_id, r.to_id, r.kind, r.note, r.created_at,
              a.name AS from_name, b.name AS to_name
         FROM kb_relation r
         JOIN kb_entry a ON a.id = r.from_id
         JOIN kb_entry b ON b.id = r.to_id
        WHERE r.project_id = ?
        ORDER BY r.created_at DESC`,
    )
    .all(projectId) as unknown as {
    id: string;
    project_id: string;
    from_id: string;
    to_id: string;
    kind: string;
    note: string;
    created_at: number;
    from_name: string;
    to_name: string;
  }[];
  return rows
    .map((r) => ({
      id: r.id,
      projectId: r.project_id,
      fromId: r.from_id,
      fromName: r.from_name,
      toId: r.to_id,
      toName: r.to_name,
      kind: ensureRelationKind(r.kind),
      note: r.note,
      createdAt: r.created_at,
      direction: opts.entryId ? (r.from_id === opts.entryId ? ("out" as const) : ("in" as const)) : undefined,
    }))
    .filter((r) => !opts.entryId || r.fromId === opts.entryId || r.toId === opts.entryId);
}

export function addRelation(
  projectId: string,
  input: { fromId: string; toId: string; kind: string; note?: string },
  db: Db = ensureMigrated(),
): KbRelationView {
  if (input.fromId === input.toId) throw new KbError("KB_BAD_RELATION", "不能把词条连到自己");
  const kind = ensureRelationKind(input.kind);
  const from = db.prepare(`SELECT name FROM kb_entry WHERE id = ? AND project_id = ?`).get(input.fromId, projectId) as
    | { name: string }
    | undefined;
  const to = db.prepare(`SELECT name FROM kb_entry WHERE id = ? AND project_id = ?`).get(input.toId, projectId) as
    | { name: string }
    | undefined;
  if (!from || !to) throw new KbError("KB_NOT_FOUND", "关系两端必须都是本项目词条");
  const existing = db
    .prepare(`SELECT id FROM kb_relation WHERE project_id = ? AND from_id = ? AND to_id = ? AND kind = ?`)
    .get(projectId, input.fromId, input.toId, kind) as { id: string } | undefined;
  const note = (input.note ?? "").slice(0, 300);
  if (existing) {
    db.prepare(`UPDATE kb_relation SET note = ? WHERE id = ?`).run(note, existing.id);
    return {
      id: existing.id,
      projectId,
      fromId: input.fromId,
      fromName: from.name,
      toId: input.toId,
      toName: to.name,
      kind,
      note,
      createdAt: now(),
    };
  }
  const id = ulid();
  const ts = now();
  db.prepare(
    `INSERT INTO kb_relation (id, project_id, from_id, to_id, kind, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, projectId, input.fromId, input.toId, kind, note, ts);
  return { id, projectId, fromId: input.fromId, fromName: from.name, toId: input.toId, toName: to.name, kind, note, createdAt: ts };
}

export function removeRelation(projectId: string, relationId: string, db: Db = ensureMigrated()): boolean {
  const res = db.prepare(`DELETE FROM kb_relation WHERE id = ? AND project_id = ?`).run(relationId, projectId);
  return Number(res.changes) > 0;
}

export function getMentions(projectId: string, entryId: string, db: Db = ensureMigrated()): KbMentionView[] {
  const rows = db
    .prepare(`SELECT chapter_idx, count, first_quote FROM kb_mention WHERE project_id = ? AND entry_id = ? ORDER BY chapter_idx`)
    .all(projectId, entryId) as unknown as { chapter_idx: number; count: number; first_quote: string }[];
  return rows.map((r) => ({ chapterIdx: r.chapter_idx, count: r.count, firstQuote: r.first_quote }));
}

/** 词条详情：词条 + 双向关系 + 章节引用 */
export function getEntryDetail(
  projectId: string,
  entryId: string,
  db: Db = ensureMigrated(),
): { entry: KbEntry; relations: (KbRelationView & { direction: "out" | "in" })[]; mentions: KbMentionView[] } | null {
  const entry = getEntry(projectId, entryId, db);
  if (!entry) return null;
  return {
    entry,
    relations: listRelations(projectId, db, { entryId }) as (KbRelationView & { direction: "out" | "in" })[],
    mentions: getMentions(projectId, entryId, db),
  };
}

export function searchKnowledge(projectId: string, query: string, db: Db = ensureMigrated(), limit = 20): KbEntry[] {
  const q = query.trim();
  if (!q) return [];
  const hits = searchDocs(db, projectId, q, Math.max(limit, 20)).filter((h) => h.docKind === "knowledge");
  const ids = hits.map((h) => h.refId);
  if (ids.length) {
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(`${SELECT_ENTRY} WHERE e.project_id = ? AND e.id IN (${placeholders})`)
      .all(projectId, ...ids) as unknown as KbRow[];
    const byId = new Map(rows.map((r) => [r.id, rowToEntry(r)]));
    return ids
      .map((id) => byId.get(id))
      .filter((e): e is KbEntry => Boolean(e))
      .slice(0, limit);
  }
  // 单字或极短词：bigram 命中不了，退化为 LIKE
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  const rows = db
    .prepare(
      `${SELECT_ENTRY} WHERE e.project_id = ? AND (e.name LIKE ? ESCAPE '\\' OR e.aliases_json LIKE ? ESCAPE '\\' OR e.summary LIKE ? ESCAPE '\\') ORDER BY e.importance DESC LIMIT ?`,
    )
    .all(projectId, like, like, like, limit) as unknown as KbRow[];
  return rows.map(rowToEntry);
}

function describeJson(raw: string | null | undefined, max = 240): string {
  if (!raw) return "";
  try {
    const v = JSON.parse(raw) as unknown;
    if (typeof v === "string") return v.slice(0, max);
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (Array.isArray(v)) {
      const bits = v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).filter(Boolean);
      return bits.join("；").slice(0, max);
    }
    if (v && typeof v === "object") {
      const bits: string[] = [];
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (bits.join("；").length >= max) break;
        if (val == null) continue;
        if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
          bits.push(`${k}：${String(val)}`);
        } else if (Array.isArray(val) && val.every((x) => typeof x === "string")) {
          bits.push(`${k}：${(val as string[]).join("、")}`);
        }
      }
      if (bits.length) return bits.join("；").slice(0, max);
      return JSON.stringify(v).slice(0, max);
    }
    return "";
  } catch {
    return raw.slice(0, max);
  }
}

const SETTING_KIND_MAP: Record<string, KbKind> = {
  world_rule: "rule",
  power_system: "power",
  geography: "location",
  faction: "faction",
  history: "event",
  taboo: "rule",
  item: "item",
};

const CANON_KIND_MAP: Record<string, KbKind> = {
  name: "character",
  place: "location",
  item: "item",
  gf_reveal: "power",
  cast: "character",
  foreshadow: "event",
  world_fact: "rule",
  power_level: "power",
};

export interface SourceEntryInput {
  kind: KbKind;
  name: string;
  aliases?: string[];
  summary?: string;
  detail?: string;
  tags?: string[];
  importance?: number;
  firstChapter?: number | null;
  sourceRef: string;
  source?: "sync" | "import" | "outline" | "chapter";
}

function upsertSourceEntryInternal(
  projectId: string,
  src: SourceEntryInput,
  db: Db,
): { entry: KbEntry | null; created: boolean; skipped?: string } {
  const kind = ensureKind(src.kind);
  const name = normalizeTerm(src.name).slice(0, 60);
  if (!name) return { entry: null, created: false, skipped: "空名字" };
  const byRef = db
    .prepare(`${SELECT_ENTRY} WHERE e.project_id = ? AND e.source_ref = ?`)
    .get(projectId, src.sourceRef) as unknown as KbRow | undefined;
  if (byRef) {
    if (byRef.locked === 1) return { entry: rowToEntry(byRef), created: false, skipped: "词条已锁定" };
    const aliases = normalizeTerms([...parseStrArray(byRef.aliases_json), ...(src.aliases ?? [])], byRef.name);
    const summary = src.summary ? src.summary.slice(0, 800) : byRef.summary;
    const detail = src.detail ? src.detail.slice(0, 20000) : byRef.detail;
    db.prepare(
      `UPDATE kb_entry SET kind = ?, name = ?, aliases_json = ?, summary = ?, detail = ?, tags_json = ?,
              importance = MAX(importance, ?), first_chapter = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      kind,
      name,
      JSON.stringify(aliases),
      summary,
      detail,
      JSON.stringify(mergeTags(parseStrArray(byRef.tags_json), src.tags)),
      clampImportance(src.importance),
      minChapter(byRef.first_chapter, src.firstChapter),
      now(),
      byRef.id,
    );
    reindexEntry(projectId, byRef.id, db);
    const entry = getEntry(projectId, byRef.id, db);
    return { entry: entry ?? rowToEntry(byRef), created: false };
  }

  const byName = findByKindName(projectId, kind, name, db);
  if (byName) {
    if (byName.source === "sync" || byName.source === "import") {
      if (byName.locked === 1) return { entry: rowToEntry(byName), created: false, skipped: "词条已锁定" };
      db.prepare(
        `UPDATE kb_entry SET summary = CASE WHEN summary = '' THEN ? ELSE summary END,
                detail = CASE WHEN detail = '' THEN ? ELSE detail END,
                source_ref = COALESCE(source_ref, ?), updated_at = ?
          WHERE id = ?`,
      ).run(
        (src.summary ?? "").slice(0, 800),
        (src.detail ?? "").slice(0, 20000),
        src.sourceRef,
        now(),
        byName.id,
      );
      reindexEntry(projectId, byName.id, db);
      const entry = getEntry(projectId, byName.id, db);
      return { entry: entry ?? rowToEntry(byName), created: false };
    }
    return {
      entry: rowToEntry(byName),
      created: false,
      skipped: `同名${KB_KIND_LABEL[kind]}「${name}」已存在，保留人工内容`,
    };
  }

  const created = createEntry(
    projectId,
    {
      kind,
      name,
      aliases: src.aliases,
      summary: src.summary,
      detail: src.detail,
      tags: src.tags,
      importance: src.importance,
      firstChapter: src.firstChapter ?? null,
      status: "canon",
      source: src.source ?? "sync",
      sourceRef: src.sourceRef,
    },
    db,
  );
  return { entry: created.entry, created: true };
}

function mergeTags(a: string[], b: string[] | undefined): string[] {
  const out = [...a];
  for (const t of b ?? []) {
    const v = normalizeTerm(t).slice(0, 20);
    if (v && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 12);
}

function minChapter(a: number | null, b: number | null | undefined): number | null {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Math.min(a, b);
}

export interface KbSyncResult {
  created: number;
  updated: number;
  skipped: number;
  total: number;
  byKind: Record<string, number>;
  warnings: string[];
}

/**
 * 把项目里已经结构化的资料同步进知识库（确定性、可重复执行、不调用模型）。
 * 来源：character / setting_entry / golden_finger / story_fact / foreshadow / canon_constraint。
 * 人工词条与锁定词条不覆盖；同名时保留人工内容。
 */
export interface SyncKnowledgeOptions {
  /** 只看这个时间点之后新建/更新过的来源行（增量同步，自动维护用）；0 或不传表示全量 */
  sinceTs?: number;
}

/**
 * 把人物 / 设定 / 金手指 / 全书事实 / 伏笔 / 开篇契约同步成知识库词条。
 * 传 sinceTs 时只处理之后有变动的来源行，每章写完自动调用时开销很小。
 */
export function syncKnowledge(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: SyncKnowledgeOptions = {},
): KbSyncResult {
  const since = Math.max(0, Math.floor(Number(opts.sinceTs ?? 0)));
  const inc = since > 0;
  const result: KbSyncResult = { created: 0, updated: 0, skipped: 0, total: 0, byKind: {}, warnings: [] };
  const track = (r: { entry?: KbEntry | null; created: boolean; skipped?: string }) => {
    result.total++;
    if (r.created) result.created++;
    else if (r.skipped) result.skipped++;
    else result.updated++;
    if (r.entry) result.byKind[r.entry.kind] = (result.byKind[r.entry.kind] ?? 0) + 1;
    if (r.skipped && !r.skipped.includes("锁定") && result.warnings.length < 20) result.warnings.push(r.skipped);
  };

  db.exec("BEGIN");
  try {
    const chars = db
      .prepare(
        `SELECT id, role, name, profile_json, first_appear_chapter FROM character WHERE project_id = ?${inc ? " AND (created_at > ? OR updated_at > ?)" : ""}`,
      )
      .all(projectId, ...(inc ? [since, since] : [])) as unknown as {
      id: string;
      role: string;
      name: string;
      profile_json: string;
      first_appear_chapter: number | null;
    }[];
    for (const c of chars) {
      let prof: Record<string, unknown> = {};
      try {
        prof = JSON.parse(c.profile_json) as Record<string, unknown>;
      } catch {
        prof = {};
      }
      const bits = [
        prof.identity ? `身份：${String(prof.identity)}` : "",
        prof.want ? `想要：${String(prof.want)}` : "",
        prof.flaw ? `缺陷：${String(prof.flaw)}` : "",
        prof.bottomLine ? `底线：${String(prof.bottomLine)}` : "",
      ].filter(Boolean);
      const arc = Array.isArray(prof.arc) ? (prof.arc as unknown[]).filter((x): x is string => typeof x === "string") : [];
      const aliases = Array.isArray(prof.aliases) ? (prof.aliases as unknown[]).filter((x): x is string => typeof x === "string") : [];
      track(
        upsertSourceEntryInternal(
          projectId,
          {
            kind: "character",
            name: c.name,
            aliases,
            summary: bits.join("｜"),
            detail: arc.length ? `人物弧：\n${arc.map((a) => `- ${a}`).join("\n")}` : "",
            tags: [ROLE_LABEL[c.role] ?? c.role],
            importance: c.role === "protagonist" ? 5 : c.role === "antagonist" || c.role === "deuteragonist" ? 4 : 3,
            firstChapter: c.first_appear_chapter,
            sourceRef: `character:${c.id}`,
          },
          db,
        ),
      );
    }

    const settings = db
      .prepare(
        `SELECT id, kind, key, title, summary, content, importance FROM setting_entry WHERE project_id = ?${
          inc ? " AND (created_at > ? OR updated_at > ?)" : ""
        }`,
      )
      .all(projectId, ...(inc ? [since, since] : [])) as unknown as {
      id: string;
      kind: string;
      key: string;
      title: string;
      summary: string;
      content: string;
      importance: number;
    }[];
    for (const s of settings) {
      const kind = SETTING_KIND_MAP[s.kind] ?? "other";
      track(
        upsertSourceEntryInternal(
          projectId,
          {
            kind,
            name: s.title || s.key,
            summary: s.summary || describeJson(s.content, 200),
            detail: describeJson(s.content, 2000),
            tags: [s.kind],
            importance: s.importance,
            sourceRef: `setting:${s.id}`,
          },
          db,
        ),
      );
    }

    const gf = db
      .prepare(
        `SELECT name, summary, rules_json, reveal_chapter FROM golden_finger WHERE project_id = ?${inc ? " AND updated_at > ?" : ""}`,
      )
      .get(projectId, ...(inc ? [since] : [])) as unknown as { name: string; summary: string; rules_json: string; reveal_chapter: number } | undefined;
    if (gf?.name) {
      track(
        upsertSourceEntryInternal(
          projectId,
          {
            kind: "power",
            name: gf.name,
            summary: gf.summary,
            detail: describeJson(gf.rules_json, 2000),
            tags: ["金手指"],
            importance: 5,
            firstChapter: gf.reveal_chapter,
            sourceRef: `golden_finger:${projectId}`,
          },
          db,
        ),
      );
    }

    const facts = db
      .prepare(
        `SELECT id, kind, key, value_json, chapter_idx FROM story_fact WHERE project_id = ?${inc ? " AND (created_at > ? OR updated_at > ?)" : ""}`,
      )
      .all(projectId, ...(inc ? [since, since] : [])) as unknown as { id: string; kind: string; key: string; value_json: string; chapter_idx: number }[];
    for (const f of facts) {
      const kind: KbKind = f.kind === "person" ? "character" : f.kind === "item" ? "item" : "event";
      let value: Record<string, unknown> = {};
      try {
        value = JSON.parse(f.value_json) as Record<string, unknown>;
      } catch {
        value = {};
      }
      const aliases = Array.isArray(value.aliases) ? (value.aliases as unknown[]).filter((x): x is string => typeof x === "string") : [];
      track(
        upsertSourceEntryInternal(
          projectId,
          {
            kind,
            name: f.key,
            aliases,
            summary: describeJson(f.value_json, 240),
            tags: ["全书事实"],
            importance: 4,
            firstChapter: f.chapter_idx > 0 ? f.chapter_idx : null,
            sourceRef: `story_fact:${f.id}`,
          },
          db,
        ),
      );
    }

    const shadows = db
      .prepare(
        `SELECT id, key, title, plant_chapter, due_chapter, payoff_chapter, status, note
           FROM foreshadow WHERE project_id = ?${inc ? " AND (created_at > ? OR updated_at > ?)" : ""}`,
      )
      .all(projectId, ...(inc ? [since, since] : [])) as unknown as {
      id: string;
      key: string;
      title: string;
      plant_chapter: number;
      due_chapter: number | null;
      payoff_chapter: number | null;
      status: string;
      note: string | null;
    }[];
    for (const f of shadows) {
      track(
        upsertSourceEntryInternal(
          projectId,
          {
            kind: "event",
            name: f.title || f.key,
            summary: `第 ${f.plant_chapter} 章埋设${f.due_chapter ? `，预计第 ${f.due_chapter} 章兑现` : ""}${
              f.note ? `｜${f.note}` : ""
            }`,
            tags: ["伏笔", f.status],
            importance: f.due_chapter ? 4 : 3,
            firstChapter: f.plant_chapter,
            sourceRef: `foreshadow:${f.id}`,
          },
          db,
        ),
      );
    }

    const canons = db
      .prepare(
        `SELECT id, kind, key, value_json FROM canon_constraint WHERE project_id = ?${inc ? " AND created_at > ?" : ""}`,
      )
      .all(projectId, ...(inc ? [since] : [])) as unknown as { id: string; kind: string; key: string; value_json: string }[];
    for (const c of canons) {
      const kind = CANON_KIND_MAP[c.kind] ?? "rule";
      track(
        upsertSourceEntryInternal(
          projectId,
          {
            kind,
            name: c.key,
            summary: describeJson(c.value_json, 200),
            detail: describeJson(c.value_json, 2000),
            tags: ["开篇契约", c.kind],
            importance: 4,
            sourceRef: `canon:${c.id}`,
          },
          db,
        ),
      );
    }

    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return result;
}

export interface MentionScanResult {
  chapters: number;
  entriesMatched: number;
  mentions: number;
  updatedFirstChapter: number;
}

/**
 * 扫描正文里对词条名/别名的引用，写 kb_mention，并回填 first_chapter。
 * 只匹配长度 ≥2 的名字（单字名/单字别名噪声太大，跳过）。
 */
export function scanMentions(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: { chapterRange?: [number, number] } = {},
): MentionScanResult {
  const entries = db
    .prepare(`SELECT id, name, aliases_json FROM kb_entry WHERE project_id = ? AND status != 'archived'`)
    .all(projectId) as unknown as { id: string; name: string; aliases_json: string }[];
  const chaptersSql = `SELECT chapter_idx, content FROM chapter
     WHERE project_id = ? AND word_count > 300${
       opts.chapterRange ? " AND chapter_idx >= ? AND chapter_idx <= ?" : ""
     } ORDER BY chapter_idx`;
  const args: (string | number)[] = [projectId];
  if (opts.chapterRange) args.push(opts.chapterRange[0], opts.chapterRange[1]);
  const chapters = db.prepare(chaptersSql).all(...args) as unknown as { chapter_idx: number; content: string }[];

  const terms = entries
    .map((e) => ({
      id: e.id,
      terms: [e.name, ...parseStrArray(e.aliases_json)].map(normalizeTerm).filter((t) => t.length >= 2),
    }))
    .filter((e) => e.terms.length > 0);

  type Hit = { count: number; quote: string };
  const hits: { entryId: string; chapterIdx: number; hit: Hit }[] = [];
  for (const ch of chapters) {
    const text = ch.content ?? "";
    if (!text) continue;
    for (const t of terms) {
      let count = 0;
      let first = -1;
      for (const term of t.terms) {
        let from = 0;
        while (true) {
          const i = text.indexOf(term, from);
          if (i < 0) break;
          if (count === 0) first = i;
          count++;
          from = i + term.length;
          if (count > 500) break;
        }
        if (count > 500) break;
      }
      if (!count) continue;
      const quote = first >= 0 ? text.slice(Math.max(0, first - 12), Math.min(text.length, first + 24)).replace(/\s+/g, " ") : "";
      hits.push({ entryId: t.id, chapterIdx: ch.chapter_idx, hit: { count, quote } });
    }
  }

  db.exec("BEGIN");
  try {
    if (opts.chapterRange) {
      db.prepare(
        `DELETE FROM kb_mention WHERE project_id = ? AND chapter_idx >= ? AND chapter_idx <= ?`,
      ).run(projectId, opts.chapterRange[0], opts.chapterRange[1]);
    } else {
      db.prepare(`DELETE FROM kb_mention WHERE project_id = ?`).run(projectId);
    }
    const ins = db.prepare(
      `INSERT INTO kb_mention (id, project_id, entry_id, chapter_idx, count, first_quote, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const firstByEntry = new Map<string, number>();
    for (const h of hits) {
      ins.run(ulid(), projectId, h.entryId, h.chapterIdx, h.hit.count, h.hit.quote, now());
      const cur = firstByEntry.get(h.entryId);
      if (cur == null || h.chapterIdx < cur) firstByEntry.set(h.entryId, h.chapterIdx);
    }
    let updatedFirstChapter = 0;
    for (const [entryId, idx] of firstByEntry) {
      const row = db.prepare(`SELECT first_chapter FROM kb_entry WHERE id = ?`).get(entryId) as
        | { first_chapter: number | null }
        | undefined;
      if (!row) continue;
      if (row.first_chapter == null || row.first_chapter > idx) {
        db.prepare(`UPDATE kb_entry SET first_chapter = ?, updated_at = ? WHERE id = ?`).run(idx, now(), entryId);
        updatedFirstChapter++;
      }
    }
    db.exec("COMMIT");
    return {
      chapters: chapters.length,
      entriesMatched: firstByEntry.size,
      mentions: hits.length,
      updatedFirstChapter,
    };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/**
 * 写完一章后自动刷新该章的词条引用（低成本：只扫本章）。
 * 库里没有词条时直接跳过，避免每章白跑一遍。
 */
export function refreshMentionsForChapter(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
): MentionScanResult | null {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM kb_entry WHERE project_id = ? AND status != 'archived'`)
    .get(projectId) as unknown as { c: number };
  if (!row.c) return null;
  return scanMentions(projectId, db, { chapterRange: [chapterIdx, chapterIdx] });
}

/**
 * 批量确认草稿：模型抽取出来的词条默认是 draft，确认后才进入 canon。
 * 不传 ids 时确认全部草稿。
 */
export function confirmEntries(
  projectId: string,
  db: Db = ensureMigrated(),
  ids: string[] = [],
): { confirmed: number } {
  const t = now();
  if (ids.length) {
    const stmt = db.prepare(
      `UPDATE kb_entry SET status = 'canon', updated_at = ? WHERE project_id = ? AND id = ? AND status = 'draft'`,
    );
    let n = 0;
    for (const id of ids) n += Number(stmt.run(t, projectId, id).changes ?? 0);
    return { confirmed: n };
  }
  const r = db
    .prepare(`UPDATE kb_entry SET status = 'canon', updated_at = ? WHERE project_id = ? AND status = 'draft'`)
    .run(t, projectId);
  return { confirmed: Number(r.changes ?? 0) };
}

export function detectConflicts(projectId: string, db: Db = ensureMigrated()): KbConflict[] {
  const rows = db
    .prepare(`SELECT id, kind, name, aliases_json FROM kb_entry WHERE project_id = ?`)
    .all(projectId) as unknown as { id: string; kind: string; name: string; aliases_json: string }[];
  const conflicts = new Map<string, KbConflict>();
  const add = (type: KbConflict["type"], term: string, r: { id: string; kind: string; name: string }) => {
    const key = `${type}:${keyOf(term)}`;
    const existing = conflicts.get(key);
    const item = { id: r.id, name: r.name, kind: ensureKind(r.kind) };
    if (existing) {
      if (!existing.entries.some((e) => e.id === item.id)) existing.entries.push(item);
    } else {
      conflicts.set(key, { type, term, entries: [item] });
    }
  };
  for (const r of rows) {
    for (const alias of parseStrArray(r.aliases_json)) {
      for (const other of rows) {
        if (other.id === r.id) continue;
        if (keyOf(other.name) === keyOf(alias)) add("alias_vs_name", alias, r);
        if (parseStrArray(other.aliases_json).some((a) => keyOf(a) === keyOf(alias))) add("alias_shared", alias, r);
      }
    }
  }
  return [...conflicts.values()].filter((c) => c.entries.length >= 1);
}

export function knowledgeStats(projectId: string, db: Db = ensureMigrated()): KbStats {
  const entries = db
    .prepare(`SELECT kind, status FROM kb_entry WHERE project_id = ?`)
    .all(projectId) as unknown as { kind: string; status: string }[];
  const byKind: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  for (const e of entries) {
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
  }
  const rel = db.prepare(`SELECT count(*) AS c FROM kb_relation WHERE project_id = ?`).get(projectId) as { c: number };
  const mentionedEntries = db
    .prepare(`SELECT count(DISTINCT entry_id) AS c FROM kb_mention WHERE project_id = ?`)
    .get(projectId) as { c: number };
  const mentionedChapters = db
    .prepare(`SELECT count(DISTINCT chapter_idx) AS c FROM kb_mention WHERE project_id = ?`)
    .get(projectId) as { c: number };
  return {
    total: entries.length,
    byKind,
    byStatus,
    relations: Number(rel.c),
    mentionedEntries: Number(mentionedEntries.c),
    mentionedChapters: Number(mentionedChapters.c),
    conflicts: detectConflicts(projectId, db).length,
  };
}

interface FocusRow {
  goal: string;
  conflict: string | null;
  hook_text: string | null;
  must_hit_json: string;
  cast_json: string | null;
  scenes_json: string | null;
}

function hitsAnyText(e: KbEntry, text: string): boolean {
  if (!text) return false;
  for (const term of [e.name, ...e.aliases]) {
    const t = normalizeTerm(term);
    if (t.length >= 2 && text.includes(t)) return true;
  }
  return false;
}

function loadFocusText(projectId: string, chapterIdx: number, db: Db): string {
  const oc = db
    .prepare(
      `SELECT goal, conflict, hook_text, must_hit_json, cast_json, scenes_json
         FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`,
    )
    .get(projectId, chapterIdx) as unknown as FocusRow | undefined;
  const prevSummary = db
    .prepare(
      `SELECT s.l1 FROM chapter_summary s JOIN chapter c ON c.id = s.chapter_id
        WHERE c.project_id = ? AND c.chapter_idx = ?`,
    )
    .get(projectId, chapterIdx - 1) as unknown as { l1: string } | undefined;
  const prev = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx - 1) as unknown as { content: string } | undefined;
  const directives = db
    .prepare(`SELECT body FROM directive WHERE project_id = ? AND active = 1 ORDER BY priority DESC LIMIT 8`)
    .all(projectId) as unknown as { body: string }[];
  return [
    oc?.goal,
    oc?.conflict,
    oc?.hook_text,
    oc?.must_hit_json,
    oc?.scenes_json,
    prevSummary?.l1,
    prev?.content ? prev.content.slice(-1200) : "",
    ...directives.map((d) => d.body),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 挑出「本章会用到」的知识库词条：
 * 1. 名字/别名在本章章纲、上一章摘要/末尾、用户指令里出现；
 * 2. 本章出场人物与主角；
 * 3. 重要度 5 的少量核心设定兜底。
 */
export function selectKnowledgeForChapter(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  limit = 30,
): KbEntry[] {
  const entries = listEntries(projectId, db, { status: "canon", limit: 500 });
  if (!entries.length) return [];
  const focus = loadFocusText(projectId, chapterIdx, db);

  const oc = db
    .prepare(`SELECT cast_json FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { cast_json: string | null } | undefined;
  let cast: string[] = [];
  try {
    cast = oc?.cast_json ? (JSON.parse(oc.cast_json) as string[]) : [];
  } catch {
    cast = [];
  }
  const protagonists = db
    .prepare(`SELECT name FROM character WHERE project_id = ? AND role = 'protagonist'`)
    .all(projectId) as unknown as { name: string }[];
  const castKeys = new Set([...cast, ...protagonists.map((p) => p.name)].map(keyOf));

  const picked = new Map<string, KbEntry>();
  for (const e of entries) {
    if (e.kind === "character" && (castKeys.has(keyOf(e.name)) || e.aliases.some((a) => castKeys.has(keyOf(a))))) {
      picked.set(e.id, e);
    } else if (hitsAnyText(e, focus)) {
      picked.set(e.id, e);
    }
  }
  // 兜底：重要度 5 的核心设定最多再补 4 条
  if (picked.size < 4) {
    for (const e of entries) {
      if (picked.size >= 4) break;
      if (e.importance >= 5) picked.set(e.id, e);
    }
  }

  return [...picked.values()]
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.importance - a.importance || a.name.localeCompare(b.name, "zh"))
    .slice(0, limit);
}

function formatEntryLine(e: KbEntry): string {
  const alias = e.aliases.length ? `（${e.aliases.slice(0, 4).join("/")}）` : "";
  const summary = e.summary.replace(/\s+/g, " ").trim();
  return `${e.name}${alias}${summary ? `：${summary.slice(0, 120)}` : ""}`;
}

/**
 * 写作上下文里的【知识库】段。按字数预算裁剪，绝不整库注入。
 */
export function renderKnowledgeBlock(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  maxChars = 1100,
): string {
  const picked = selectKnowledgeForChapter(projectId, chapterIdx, db);
  if (!picked.length) return "";
  const pickedIds = new Set(picked.map((e) => e.id));
  const relations = listRelations(projectId, db).filter(
    (r) => pickedIds.has(r.fromId) || pickedIds.has(r.toId),
  );

  const groups = new Map<KbKind, KbEntry[]>();
  for (const e of picked) {
    const arr = groups.get(e.kind) ?? [];
    arr.push(e);
    groups.set(e.kind, arr);
  }

  const parts: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    const need = line.length + 1;
    if (used + need > maxChars) return false;
    parts.push(line);
    used += need;
    return true;
  };

  for (const kind of KB_KINDS) {
    const list = groups.get(kind);
    if (!list?.length) continue;
    if (!push(`${KB_KIND_LABEL[kind]}：`)) break;
    for (const e of list) {
      if (!push(`- ${formatEntryLine(e)}`)) break;
    }
  }

  if (relations.length && used < maxChars - 10) {
    const lines = relations.slice(0, 8).map((r) => `${r.fromName} —[${KB_RELATION_LABEL[r.kind]}]→ ${r.toName}${r.note ? `（${r.note.slice(0, 40)}）` : ""}`);
    if (push("关系：")) {
      for (const line of lines) {
        if (!push(`- ${line}`)) break;
      }
    }
  }

  if (!parts.length) return "";
  return ["【知识库 · 已确认设定】", ...parts].join("\n");
}

export interface KbExportEntry {
  kind: KbKind;
  name: string;
  aliases: string[];
  summary: string;
  detail: string;
  tags: string[];
  status: KbStatus;
  importance: number;
  locked: boolean;
  firstChapter: number | null;
}

export interface KbExportBundle {
  format: "novel-kb";
  version: 1;
  exportedAt: number;
  entries: KbExportEntry[];
  relations: { fromName: string; fromKind: KbKind; toName: string; toKind: KbKind; kind: KbRelationKind; note: string }[];
}

export function exportKnowledge(projectId: string, db: Db = ensureMigrated()): KbExportBundle {
  const entries = listEntries(projectId, db, { limit: 1000 });
  const byId = new Map(entries.map((e) => [e.id, e]));
  const relations = listRelations(projectId, db)
    .map((r) => {
      const from = byId.get(r.fromId);
      const to = byId.get(r.toId);
      return from && to
        ? { fromName: from.name, fromKind: from.kind, toName: to.name, toKind: to.kind, kind: r.kind, note: r.note }
        : null;
    })
    .filter((r): r is NonNullable<typeof r> => Boolean(r));
  return {
    format: "novel-kb",
    version: 1,
    exportedAt: now(),
    entries: entries.map((e) => ({
      kind: e.kind,
      name: e.name,
      aliases: e.aliases,
      summary: e.summary,
      detail: e.detail,
      tags: e.tags,
      status: e.status,
      importance: e.importance,
      locked: e.locked,
      firstChapter: e.firstChapter,
    })),
    relations,
  };
}

/**
 * 导入知识库。同名同类型词条做合并更新（保留原 locked 状态），关系按名字重建。
 */
export function importKnowledge(
  projectId: string,
  payload: KbExportBundle,
  db: Db = ensureMigrated(),
): { created: number; updated: number; relations: number; errors: string[] } {
  if (!payload || payload.format !== "novel-kb" || !Array.isArray(payload.entries)) {
    throw new KbError("KB_BAD_IMPORT", "不是有效的知识库导出文件");
  }
  let created = 0;
  let updated = 0;
  const errors: string[] = [];
  db.exec("BEGIN");
  try {
    for (const e of payload.entries.slice(0, 2000)) {
      try {
        const r = upsertSourceEntryInternal(
          projectId,
          { ...e, sourceRef: `import:${e.kind}:${e.name}`, source: "import" },
          db,
        );
        if (r.entry && e.locked) {
          db.prepare(`UPDATE kb_entry SET locked = 1 WHERE id = ?`).run(r.entry.id);
        }
        if (r.created) created++;
        else updated++;
      } catch (err) {
        if (errors.length < 10) errors.push(`${e.name}：${(err as Error).message}`);
      }
    }
    let relCount = 0;
    const byName = new Map(
      (
        db.prepare(`SELECT id, kind, name FROM kb_entry WHERE project_id = ?`).all(projectId) as unknown as {
          id: string;
          kind: string;
          name: string;
        }[]
      ).map((r) => [`${r.kind}:${keyOf(r.name)}`, r.id]),
    );
    for (const r of payload.relations ?? []) {
      const from = byName.get(`${r.fromKind}:${keyOf(r.fromName)}`);
      const to = byName.get(`${r.toKind}:${keyOf(r.toName)}`);
      if (!from || !to || from === to) continue;
      try {
        addRelation(projectId, { fromId: from, toId: to, kind: r.kind, note: r.note }, db);
        relCount++;
      } catch {
        /* 忽略单条坏关系 */
      }
    }
    db.exec("COMMIT");
    return { created, updated, relations: relCount, errors };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
