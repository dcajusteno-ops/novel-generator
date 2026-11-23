import type { Db } from "../db/driver.ts";
import { expandFocusTerms } from "./synonyms.ts";
import { aliasesOfFamily, genreFamilyOf } from "./genres.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { toIndexText, toMatchQuery } from "../db/fts.ts";
import { now, ulid } from "../util/id.ts";

/**
 * 写作知识库（全局，跨书复用）。
 *
 * 与项目级 kb_entry 的分工：
 * - kb_entry：某本书自己的设定（人物/地点/势力），写完一章就扫引用，服务这一本书；
 * - craft_doc：生成小说时用的写作知识（方法论 / 拆书案例 / 素材片段 / 设定资产 / 题材模板），
 *   不随项目删除，按「阶段 + 频道 + 题材 + 本次焦点」检索后注入 prompt。
 *
 * 设计原则：
 * 1. 一条文档只服务一件事：正文注入只用 summary/body 的裁剪结果，不整库塞。
 * 2. 内置来源（skills / builtin）靠 (source, source_ref) 幂等，重复导入只更新不重复建。
 * 3. 检索复用同一套中文 bigram FTS 方案，但用独立的 craft_fts（知识库不绑项目）。
 * 4. 锁定文档（locked）导入/种子不覆盖，避免人工精修被冲掉。
 */

export const CRAFT_KINDS = ["methodology", "case", "fragment", "asset", "template"] as const;
export type CraftKind = (typeof CRAFT_KINDS)[number];

// 与 src/core/skills/manifest.ts 的 StageSkills 对齐：注入时按阶段取对应方法论
export const CRAFT_STAGES = [
  "",
  "brief",
  "overview",
  "outline",
  "volume",
  "opening.plan",
  "opening.draft",
  "chapter.outline",
  "chapter",
  "chapter.deslop",
  "chapter.audit",
  "wholebook.audit",
  "any",
] as const;
export type CraftStage = (typeof CRAFT_STAGES)[number];

export const CRAFT_STATUSES = ["active", "archived"] as const;
export type CraftStatus = (typeof CRAFT_STATUSES)[number];

export const CRAFT_SOURCES = ["manual", "import", "extract", "skills", "builtin", "sync"] as const;
export type CraftSource = (typeof CRAFT_SOURCES)[number];

export const CRAFT_KIND_LABELS: Record<CraftKind, string> = {
  methodology: "方法论",
  case: "拆书案例",
  fragment: "素材片段",
  asset: "设定资产",
  template: "题材模板",
};

export const CRAFT_STAGE_LABELS: Record<string, string> = {
  "": "通用",
  any: "通用",
  brief: "立项",
  overview: "总览设定",
  outline: "全书大纲",
  volume: "卷纲",
  "opening.plan": "开篇方案",
  "opening.draft": "开篇正文",
  "chapter.outline": "章纲",
  chapter: "正文",
  "chapter.deslop": "去 AI 味",
  "chapter.audit": "章节质检",
  "wholebook.audit": "全文检测",
};

export const CRAFT_SOURCE_LABELS: Record<CraftSource, string> = {
  manual: "手写",
  import: "导入",
  extract: "正文抽取",
  skills: "技能库",
  builtin: "内置",
  sync: "同步",
};

export const CRAFT_STATUS_LABELS: Record<CraftStatus, string> = {
  active: "启用",
  archived: "归档",
};

const CRAFT_STAGE_SET = new Set<string>(CRAFT_STAGES);
const CRAFT_KIND_SET = new Set<string>(CRAFT_KINDS);
const CRAFT_SOURCE_SET = new Set<string>(CRAFT_SOURCES);

export class CraftError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CraftError";
    this.code = code;
  }
}

export interface CraftDoc {
  id: string;
  kind: CraftKind;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  channel: string;
  genre: string;
  stage: string;
  source: CraftSource;
  sourceRef: string;
  status: CraftStatus;
  importance: number;
  locked: boolean;
  usageCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CraftDocInput {
  kind?: CraftKind;
  title: string;
  summary?: string;
  body?: string;
  tags?: string | string[];
  channel?: string;
  genre?: string;
  stage?: string;
  source?: CraftSource;
  sourceRef?: string;
  status?: CraftStatus;
  importance?: number;
  locked?: boolean;
}

export interface CraftFilter {
  kind?: string;
  stage?: string;
  status?: string;
  channel?: string;
  genre?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface CraftStats {
  total: number;
  byKind: Record<string, number>;
  bySource: Record<string, number>;
  archived: number;
  locked: number;
}

export interface CraftHit {
  id: string;
  title: string;
  kind: CraftKind;
  stage: string;
  summary: string;
  score: number;
}

interface CraftRow {
  id: string;
  kind: string;
  title: string;
  summary: string;
  body: string;
  tags_json: string;
  channel: string;
  genre: string;
  stage: string;
  source: string;
  source_ref: string;
  status: string;
  importance: number;
  locked: number;
  usage_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function normalizeTags(input: string | string[] | undefined | null): string[] {
  const list = Array.isArray(input) ? input : String(input ?? "").split(/[,，、;；\s]+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of list) {
    const v = String(t).trim();
    if (!v) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v.slice(0, 24));
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizeStage(stage: string | null | undefined): string {
  const s = String(stage ?? "").trim();
  if (!s) return "";
  if (s === "any") return "any";
  if (!CRAFT_STAGE_SET.has(s)) {
    throw new CraftError("CRAFT_BAD_STAGE", `未知的适用阶段：${s}（可用：${CRAFT_STAGES.filter(Boolean).join(" / ")}）`);
  }
  return s;
}

function ensureKind(kind: string | undefined): CraftKind {
  const k = String(kind ?? "methodology");
  if (!CRAFT_KIND_SET.has(k)) {
    throw new CraftError("CRAFT_BAD_KIND", `未知的知识类型：${k}（可用：${CRAFT_KINDS.join(" / ")}）`);
  }
  return k as CraftKind;
}

function ensureSource(source: string | undefined): CraftSource {
  const s = String(source ?? "manual");
  if (!CRAFT_SOURCE_SET.has(s)) {
    throw new CraftError("CRAFT_BAD_SOURCE", `未知的来源：${s}`);
  }
  return s as CraftSource;
}

function clampImportance(v: number | undefined): number {
  const n = Math.round(Number(v ?? 3));
  if (!Number.isFinite(n)) return 3;
  return Math.min(5, Math.max(1, n));
}

function rowToDoc(row: CraftRow): CraftDoc {
  return {
    id: row.id,
    kind: row.kind as CraftKind,
    title: row.title,
    summary: row.summary,
    body: row.body,
    tags: parseJson<string[]>(row.tags_json, []),
    channel: row.channel,
    genre: row.genre,
    stage: row.stage,
    source: row.source as CraftSource,
    sourceRef: row.source_ref,
    status: row.status as CraftStatus,
    importance: row.importance,
    locked: row.locked === 1,
    usageCount: row.usage_count,
    lastUsedAt: row.last_used_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function searchTextOf(doc: {
  title: string;
  summary?: string;
  body?: string;
  tags?: string[];
  channel?: string;
  genre?: string;
}): string {
  return toIndexText(
    [doc.title, (doc.tags ?? []).join(" "), doc.summary ?? "", doc.body ?? "", doc.channel ?? "", doc.genre ?? ""].join("\n"),
  );
}

/**
 * 题材筛选：既认家族名（玄幻），也认这一族的全部别名（传统玄幻、异世大陆…）。
 * 模板类条目存的是番茄原始分类名，方法论存的是家族名，只做等值比较会互相漏掉。
 */
function genreLibWhere(value: string, prefix: string): { sql: string; params: string[] } {
  const raw = value.trim();
  const family = genreFamilyOf(raw);
  const set = new Set<string>([raw]);
  if (family) {
    set.add(family);
    for (const a of aliasesOfFamily(family)) set.add(a);
  }
  const values = [...set].filter(Boolean);
  const holes = values.map(() => "?").join(",");
  return {
    sql: `(${prefix}genre IN (${holes}) OR ${prefix}genre = '' OR ${prefix}genre = '通用')`,
    params: values,
  };
}

export function listCraftDocs(db: Db, filter: CraftFilter = {}): { docs: CraftDoc[]; total: number; stats: CraftStats } {  const limit = Math.min(500, Math.max(1, filter.limit ?? 200));
  const offset = Math.max(0, Math.floor(filter.offset ?? 0));
  const status = filter.status && filter.status !== "all" ? filter.status : "";
  const kind = filter.kind && filter.kind !== "all" ? filter.kind : "";
  const stage = filter.stage && filter.stage !== "all" ? normalizeStage(filter.stage) : "";
  const channel = (filter.channel ?? "").trim();
  const genre = (filter.genre ?? "").trim();

  if (filter.q?.trim()) {
    const q = filter.q.trim();
    const match = toMatchQuery(q);
    if (!match) return { docs: [], total: 0, stats: craftStats(db) };
    const where: string[] = ["craft_fts MATCH ?"];
    const params: (string | number)[] = [match];
    if (kind) {
      where.push("d.kind = ?");
      params.push(kind);
    }
    if (status) {
      where.push("d.status = ?");
      params.push(status);
    } else {
      where.push("d.status != 'archived'");
    }
    if (stage) {
      where.push("(d.stage = ? OR d.stage = '' OR d.stage = 'any')");
      params.push(stage);
    }
    if (channel) {
      where.push("(d.channel = ? OR d.channel = '')");
      params.push(channel);
    }
    if (genre) {
      const g = genreLibWhere(genre, "d.");
      where.push(g.sql);
      params.push(...g.params);
    }
    const total = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM craft_fts JOIN craft_doc d ON d.rowid = craft_fts.rowid WHERE ${where.join(" AND ")}`)
        .get(...params) as unknown as { c: number }
    ).c;
    const rows = db
      .prepare(
        `SELECT d.* FROM craft_fts JOIN craft_doc d ON d.rowid = craft_fts.rowid
          WHERE ${where.join(" AND ")}
          ORDER BY bm25(craft_fts) ASC, d.importance DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as CraftRow[];
    const docs = rows.map(rowToDoc);
    return { docs, total, stats: craftStats(db) };
  }

  const where = ["1=1"];
  const params: (string | number)[] = [];
  if (status) {
    where.push("status = ?");
    params.push(status);
  }
  if (kind) {
    where.push("kind = ?");
    params.push(kind);
  }
  if (stage) {
    where.push("(stage = ? OR stage = '' OR stage = 'any')");
    params.push(stage);
  }
  if (channel) {
    where.push("(channel = ? OR channel = '')");
    params.push(channel);
  }
  if (genre) {
    const g = genreLibWhere(genre, "");
    where.push(g.sql);
    params.push(...g.params);
  }
  const total = (
    db.prepare(`SELECT COUNT(*) AS c FROM craft_doc WHERE ${where.join(" AND ")}`).get(...params) as unknown as { c: number }
  ).c;
  const rows = db
    .prepare(
      `SELECT * FROM craft_doc WHERE ${where.join(" AND ")}
        ORDER BY importance DESC, updated_at DESC, title ASC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as unknown as CraftRow[];
  const docs = rows.map(rowToDoc);
  return { docs, total, stats: craftStats(db) };
}

export function craftStats(db: Db): CraftStats {
  const rows = db
    .prepare(`SELECT kind, source, status, locked, count(*) AS c FROM craft_doc GROUP BY kind, source, status, locked`)
    .all() as unknown as { kind: string; source: string; status: string; locked: number; c: number }[];
  const byKind: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  let total = 0;
  let archived = 0;
  let locked = 0;
  for (const r of rows) {
    total += r.c;
    if (r.status === "archived") archived += r.c;
    if (r.locked === 1) locked += r.c;
    if (r.status !== "archived") {
      byKind[r.kind] = (byKind[r.kind] ?? 0) + r.c;
      bySource[r.source] = (bySource[r.source] ?? 0) + r.c;
    }
  }
  return { total, byKind, bySource, archived, locked };
}

export function getCraftDoc(db: Db, id: string): CraftDoc | null {
  const row = db.prepare(`SELECT * FROM craft_doc WHERE id = ?`).get(id) as unknown as CraftRow | undefined;
  return row ? rowToDoc(row) : null;
}

function findDuplicate(db: Db, kind: CraftKind, title: string, exceptId?: string): CraftRow | undefined {
  const row = db
    .prepare(`SELECT * FROM craft_doc WHERE kind = ? AND title = ? AND status != 'archived' AND id != ? LIMIT 1`)
    .get(kind, title, exceptId ?? "") as unknown as CraftRow | undefined;
  return row;
}

export function createCraftDoc(db: Db, input: CraftDocInput): { doc: CraftDoc; warning?: string } {
  const kind = ensureKind(input.kind);
  const title = String(input.title ?? "").trim();
  if (!title) throw new CraftError("CRAFT_TITLE_REQUIRED", "标题不能为空");
  if (title.length > 80) throw new CraftError("CRAFT_TITLE_TOO_LONG", "标题最多 80 字");
  const source = ensureSource(input.source);
  const sourceRef = String(input.sourceRef ?? "").trim();
  const dup = findDuplicate(db, kind, title);
  if (dup && source === "manual") {
    throw new CraftError("CRAFT_DUPLICATE", `已存在同类同名的知识条目「${title}」`);
  }
  const id = ulid();
  const t = now();
  const summary = String(input.summary ?? "").trim().slice(0, 400);
  const body = String(input.body ?? "").trim();
  const tags = normalizeTags(input.tags);
  const stage = normalizeStage(input.stage);
  const channel = ["男频", "女频"].includes(String(input.channel ?? "")) ? String(input.channel) : "";
  const genre = String(input.genre ?? "").trim().slice(0, 20);
  const status: CraftStatus = input.status === "archived" ? "archived" : "active";
  const importance = clampImportance(input.importance);
  const locked = input.locked ? 1 : 0;
  db.prepare(
    `INSERT INTO craft_doc
       (id, kind, title, summary, body, tags_json, channel, genre, stage, source, source_ref,
        status, importance, locked, usage_count, last_used_at, bigram_text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
  ).run(
    id,
    kind,
    title,
    summary,
    body,
    JSON.stringify(tags),
    channel,
    genre,
    stage,
    source,
    sourceRef,
    status,
    importance,
    locked,
    searchTextOf({ title, summary, body, tags, channel, genre }),
    t,
    t,
  );
  return {
    doc: getCraftDoc(db, id)!,
    warning: dup ? `与已有条目「${dup.title}」同名，已同时保留` : undefined,
  };
}

export function updateCraftDoc(db: Db, id: string, patch: Partial<CraftDocInput>): CraftDoc {
  const existing = getCraftDoc(db, id);
  if (!existing) throw new CraftError("CRAFT_NOT_FOUND", "知识条目不存在");
  const kind = patch.kind ? ensureKind(patch.kind) : existing.kind;
  const title = patch.title !== undefined ? String(patch.title).trim() : existing.title;
  if (!title) throw new CraftError("CRAFT_TITLE_REQUIRED", "标题不能为空");
  if (title.length > 80) throw new CraftError("CRAFT_TITLE_TOO_LONG", "标题最多 80 字");
  if (patch.title !== undefined && patch.title !== existing.title) {
    const dup = findDuplicate(db, kind, title, id);
    if (dup) throw new CraftError("CRAFT_DUPLICATE", `已存在同类同名的知识条目「${title}」`);
  }
  const summary = patch.summary !== undefined ? String(patch.summary).trim().slice(0, 400) : existing.summary;
  const body = patch.body !== undefined ? String(patch.body).trim() : existing.body;
  const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags;
  const channel =
    patch.channel !== undefined
      ? ["男频", "女频"].includes(String(patch.channel))
        ? String(patch.channel)
        : ""
      : existing.channel;
  const genre = patch.genre !== undefined ? String(patch.genre).trim().slice(0, 20) : existing.genre;
  const stage = patch.stage !== undefined ? normalizeStage(patch.stage) : existing.stage;
  const status: CraftStatus =
    patch.status === "archived" ? "archived" : patch.status === "active" ? "active" : existing.status;
  const importance = patch.importance !== undefined ? clampImportance(patch.importance) : existing.importance;
  const locked = patch.locked !== undefined ? (patch.locked ? 1 : 0) : existing.locked ? 1 : 0;
  const t = now();
  db.prepare(
    `UPDATE craft_doc SET
       kind = ?, title = ?, summary = ?, body = ?, tags_json = ?, channel = ?, genre = ?, stage = ?,
       status = ?, importance = ?, locked = ?, bigram_text = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    kind,
    title,
    summary,
    body,
    JSON.stringify(tags),
    channel,
    genre,
    stage,
    status,
    importance,
    locked,
    searchTextOf({ title, summary, body, tags, channel, genre }),
    t,
    id,
  );
  return getCraftDoc(db, id)!;
}

export function deleteCraftDoc(db: Db, id: string): void {
  const existing = getCraftDoc(db, id);
  if (!existing) throw new CraftError("CRAFT_NOT_FOUND", "知识条目不存在");
  if (existing.locked) throw new CraftError("CRAFT_LOCKED", "条目已锁定，先解锁再删除");
  db.prepare(`DELETE FROM craft_doc WHERE id = ?`).run(id);
}

export function searchCraftDocs(db: Db, query: string, limit = 12): CraftHit[] {
  const q = query.trim();
  if (!q) return [];
  // 检索不只看字面：同义组说法也一起匹配（「打脸」能搜到写「羞辱」的条目）
  const parts = [toMatchQuery(q)];
  for (const t of expandFocusTerms(q)) {
    const m = toMatchQuery(t);
    if (m && !parts.includes(m)) parts.push(m);
  }
  const match = parts.filter(Boolean).join(" OR ");
  if (!match) return [];
  const rows = db
    .prepare(
      `SELECT d.id, d.title, d.kind, d.stage, d.summary, bm25(craft_fts) AS score
         FROM craft_fts JOIN craft_doc d ON d.rowid = craft_fts.rowid
        WHERE craft_fts MATCH ? AND d.status = 'active'
        ORDER BY score ASC
        LIMIT ?`,
    )
    .all(match, Math.min(50, Math.max(1, limit))) as unknown as {
    id: string;
    title: string;
    kind: CraftKind;
    stage: string;
    summary: string;
    score: number;
  }[];
  return rows;
}

export function touchCraftUsage(db: Db, ids: string[]): void {
  if (!ids.length) return;
  const t = now();
  const stmt = db.prepare(`UPDATE craft_doc SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?`);
  for (const id of ids) stmt.run(t, id);
}

/** 内置/批量导入用：按 (source, source_ref) 幂等，无 ref 时按 (kind,title) 合并 */
export function upsertCraftDoc(db: Db, input: CraftDocInput): { doc: CraftDoc; created: boolean } {
  const kind = ensureKind(input.kind);
  const title = String(input.title ?? "").trim();
  if (!title) throw new CraftError("CRAFT_TITLE_REQUIRED", "标题不能为空");
  const source = ensureSource(input.source);
  const sourceRef = String(input.sourceRef ?? "").trim();

  let existing: CraftDoc | null = null;
  if (sourceRef) {
    const row = db
      .prepare(`SELECT * FROM craft_doc WHERE source = ? AND source_ref = ? LIMIT 1`)
      .get(source, sourceRef) as unknown as CraftRow | undefined;
    existing = row ? rowToDoc(row) : null;
  } else {
    // 回导时归档条目也要能对上，否则同一份备份反复导入会造出重复条目
    const row = db
      .prepare(`SELECT * FROM craft_doc WHERE kind = ? AND title = ? LIMIT 1`)
      .get(kind, title) as unknown as CraftRow | undefined;
    existing = row ? rowToDoc(row) : null;
  }

  if (!existing) {
    const created = createCraftDoc(db, { ...input, source, sourceRef, kind, title });
    return { doc: created.doc, created: true };
  }
  if (existing.locked) return { doc: existing, created: false };
  const doc = updateCraftDoc(db, existing.id, {
    kind,
    title,
    summary: input.summary ?? existing.summary,
    body: input.body ?? existing.body,
    tags: input.tags ?? existing.tags,
    channel: input.channel !== undefined ? input.channel : existing.channel,
    genre: input.genre !== undefined ? input.genre : existing.genre,
    stage: input.stage !== undefined ? input.stage : existing.stage,
    status: input.status ?? existing.status,
    importance: input.importance ?? existing.importance,
  });
  return { doc, created: false };
}

export interface CraftBundleItem extends Omit<CraftDocInput, "tags"> {
  tags?: string[];
}

export interface CraftBundle {
  format: "novel-craft";
  version: 1;
  exportedAt: number;
  items: CraftBundleItem[];
}

export function exportCraft(db: Db): CraftBundle {
  const rows = db.prepare(`SELECT * FROM craft_doc ORDER BY kind, importance DESC, title`).all() as unknown as CraftRow[];
  return {
    format: "novel-craft",
    version: 1,
    exportedAt: now(),
    items: rows.map((r) => {
      const d = rowToDoc(r);
      return {
        kind: d.kind,
        title: d.title,
        summary: d.summary,
        body: d.body,
        tags: d.tags,
        channel: d.channel,
        genre: d.genre,
        stage: d.stage,
        source: d.source,
        sourceRef: d.sourceRef,
        status: d.status,
        importance: d.importance,
        locked: d.locked,
      };
    }),
  };
}

export function importCraft(
  db: Db,
  bundle: unknown,
): { created: number; updated: number; skipped: number; items: CraftDoc[] } {
  const b = bundle as Partial<CraftBundle> | null;
  if (!b || b.format !== "novel-craft" || !Array.isArray(b.items)) {
    throw new CraftError("CRAFT_BAD_BUNDLE", "不是有效的写作知识库导出文件（format 应为 novel-craft）");
  }
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const docs: CraftDoc[] = [];
  for (const item of b.items) {
    if (!item || typeof item.title !== "string" || !item.title.trim()) {
      skipped++;
      continue;
    }
    if (!CRAFT_KIND_SET.has(String(item.kind ?? ""))) {
      skipped++;
      continue;
    }
    const res = upsertCraftDoc(db, {
      ...item,
      tags: item.tags,
      source: item.source ?? "import",
      sourceRef: item.sourceRef ?? "",
    });
    docs.push(res.doc);
    if (res.created) created++;
    else updated++;
  }
  return { created, updated, skipped, items: docs };
}

export interface ImportTextOptions {
  text: string;
  title?: string;
  kind?: CraftKind;
  stage?: string;
  channel?: string;
  genre?: string;
  tags?: string | string[];
  importance?: number;
  /** sections：按 markdown 的 `## 标题` 切成多条；single：整段一条 */
  mode?: "single" | "sections";
  source?: CraftSource;
}

/** 把一段粘贴/上传的文本导入知识库；sections 模式按二级标题拆条 */
export function importCraftText(
  db: Db,
  opts: ImportTextOptions,
): { created: number; docs: CraftDoc[] } {
  const text = String(opts.text ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) throw new CraftError("CRAFT_EMPTY_TEXT", "导入内容为空");
  const mode = opts.mode ?? "single";
  const docs: CraftDoc[] = [];
  if (mode === "sections") {
    const parts: { title: string; body: string }[] = [];
    let current: { title: string; body: string[] } | null = null;
    for (const line of text.split("\n")) {
      const m = /^#{2,3}\s+(.+)$/.exec(line.trim());
      if (m) {
        if (current) parts.push({ title: current.title, body: current.body.join("\n").trim() });
        current = { title: m[1].trim().slice(0, 80), body: [] };
      } else if (current) {
        current.body.push(line);
      }
    }
    if (current) parts.push({ title: current.title, body: current.body.join("\n").trim() });
    if (!parts.length) {
      parts.push({ title: (opts.title ?? "导入内容").slice(0, 80), body: text });
    }
    for (const p of parts) {
      if (!p.title || p.body.length < 10) continue;
      const res = upsertCraftDoc(db, {
        kind: opts.kind ?? "methodology",
        title: p.title,
        summary: firstSentence(p.body).slice(0, 200),
        body: p.body,
        tags: opts.tags,
        stage: opts.stage ?? "any",
        channel: opts.channel,
        genre: opts.genre,
        importance: opts.importance,
        source: opts.source ?? "import",
      });
      docs.push(res.doc);
    }
  } else {
    const title = (opts.title ?? text.split("\n")[0].replace(/^#+\s*/, "")).trim().slice(0, 80) || "导入内容";
    const res = upsertCraftDoc(db, {
      kind: opts.kind ?? "methodology",
      title,
      summary: firstSentence(text).slice(0, 200),
      body: text,
      tags: opts.tags,
      stage: opts.stage ?? "any",
      channel: opts.channel,
      genre: opts.genre,
      importance: opts.importance,
      source: opts.source ?? "import",
    });
    docs.push(res.doc);
  }
  if (!docs.length) throw new CraftError("CRAFT_EMPTY_TEXT", "没有解析出可用内容（sections 模式需要 ## 标题）");
  return { created: docs.length, docs };
}

export function firstSentence(text: string): string {
  const s = text.replace(/[#>*`]/g, " ").replace(/\s+/g, " ").trim();
  const m = /[^。！？!?]{6,}[。！？!?]/.exec(s);
  return (m ? m[0] : s.slice(0, 120)).trim();
}

/** 供上下文注入：把一条知识裁成一句话参考（摘要优先，其次正文开头） */
export function craftGist(doc: CraftDoc, maxChars: number): string {
  const raw = (doc.summary || doc.body || "").replace(/[#>*`]/g, "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(20, maxChars - 1)).trim()}…`;
}

export function craftDb(db?: Db): Db {
  return db ?? ensureMigrated();
}
