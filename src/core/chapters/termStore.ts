/**
 * 名词替换词表的读写（全局默认 + 单本覆盖）。
 *
 * 表：term_rule —— project_id 为 NULL 是全局规则（所有作品共用），有值则是某本书的覆盖规则。
 * 生效口径：全局规则打底，这本书里写了同一条「原文」就以本书那行为准（可改代称，也可 enabled=0 表示本书不换）。
 * 页面 /settings/terms 上可切换「全局 / 某本书」来增删改；正文清洗（realia.ts）与质量门禁 27 都读这里。
 */

import { ensureMigrated } from "../db/migrate.ts";
import type { Db } from "../db/driver.ts";
import { now } from "../util/id.ts";
import { BUILTIN_TERMS } from "./realiaData.ts";
import {
  invalidateTermRules,
  previewRealia,
  termRules,
  type TermHit,
  type TermRuleRow,
} from "./realia.ts";

export class TermError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TermError";
  }
}

export interface TermRow extends TermRuleRow {
  createdAt: number;
  updatedAt: number;
  /** global = 全局默认；project = 这本书自己的覆盖规则 */
  scope: "global" | "project";
}

interface TermDbRow {
  id: number;
  project_id: string | null;
  source: string;
  target: string;
  tag: string | null;
  is_regex: number;
  enabled: number;
  builtin: number;
  priority: number;
  created_at: number;
  updated_at: number;
}

const SELECT = `SELECT id, project_id, source, target, tag, is_regex, enabled, builtin, priority, created_at, updated_at FROM term_rule`;

function toView(r: TermDbRow): TermRow {
  return {
    id: r.id,
    projectId: r.project_id,
    scope: r.project_id ? "project" : "global",
    source: r.source,
    target: r.target,
    tag: r.tag ?? "自定义",
    isRegex: r.is_regex === 1,
    enabled: r.enabled === 1,
    builtin: r.builtin === 1,
    priority: r.priority,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * 列表：看全局时只返回全局规则；看某本书时返回「全局 + 本书」两套，
 * 并在每行标出 `overriddenByProject`（本书已覆盖这条全局规则）或 `overridesGlobal`（这行就是覆盖）。
 */
export function listTermRules(
  db: Db = ensureMigrated(),
  projectId?: string | null,
): (TermRow & { overriddenByProject?: boolean })[] {
  const rows = (
    projectId
      ? (db.prepare(`${SELECT} WHERE project_id IS NULL OR project_id = ? ORDER BY priority ASC, id ASC`).all(projectId) as unknown as TermDbRow[])
      : (db.prepare(`${SELECT} WHERE project_id IS NULL ORDER BY priority ASC, id ASC`).all() as unknown as TermDbRow[])
  ).map(toView);
  if (!projectId) return rows;
  const projectSources = new Set(rows.filter((r) => r.scope === "project").map((r) => r.source));
  return rows.map((r) => (r.scope === "global" ? { ...r, overriddenByProject: projectSources.has(r.source) } : r));
}

function projectArg(projectId?: string | null): string | null {
  const p = (projectId ?? "").trim();
  return p ? p : null;
}

function assertSource(source: string, isRegex: boolean): string {
  const s = source.trim();
  if (!s) throw new TermError("「原文」不能为空");
  if (s.length > 120) throw new TermError("「原文」太长了（最多 120 字）");
  if (isRegex) {
    try {
      new RegExp(s);
    } catch (e) {
      throw new TermError(`正则写错了：${(e as Error).message}`);
    }
  }
  return s;
}

function assertTarget(target: string): string {
  const t = target.trim();
  if (!t) throw new TermError("「替换为」不能为空（想删词请用正则删除或直接停用这条规则）");
  if (t.length > 120) throw new TermError("「替换为」太长了（最多 120 字）");
  return t;
}

export interface TermInput {
  /** 作用域：null/空 = 全局规则；有值 = 这本书的覆盖规则 */
  projectId?: string | null;
  source?: string;
  target?: string;
  tag?: string;
  isRegex?: boolean;
  enabled?: boolean;
  priority?: number;
}

export function createTermRule(input: TermInput, db: Db = ensureMigrated()): TermRow {
  const projectId = projectArg(input.projectId);
  const isRegex = Boolean(input.isRegex);
  const source = assertSource(String(input.source ?? ""), isRegex);
  const target = assertTarget(String(input.target ?? ""));
  const dup = db
    .prepare("SELECT id FROM term_rule WHERE source = ? AND COALESCE(project_id, '') = ?")
    .get(source, projectId ?? "") as { id: number } | undefined;
  if (dup) throw new TermError(`「${source}」在${projectId ? "这本书" : "全局词表"}里已经有了（#${dup.id}）`);
  const maxRow = db
    .prepare("SELECT COALESCE(MAX(priority), 0) AS p FROM term_rule WHERE COALESCE(project_id, '') = ?")
    .get(projectId ?? "") as { p: number } | undefined;
  const priority = Number.isFinite(input.priority) ? Number(input.priority) : (maxRow?.p ?? 0) + 1;
  const t = now();
  const info = db
    .prepare(
      `INSERT INTO term_rule (project_id, source, target, tag, is_regex, enabled, builtin, priority, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    )
    .run(
      projectId,
      source,
      target,
      String(input.tag ?? (projectId ? "本书覆盖" : "自定义")),
      isRegex ? 1 : 0,
      input.enabled === false ? 0 : 1,
      priority,
      t,
      t,
    );
  invalidateTermRules();
  const id = Number(info.lastInsertRowid);
  return listTermRules(db, projectId).find((r) => r.id === id)!;
}

export function updateTermRule(id: number, input: TermInput, db: Db = ensureMigrated()): TermRow {
  const cur = db.prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as TermDbRow | undefined;
  if (!cur) throw new TermError(`没有找到 #${id} 这条规则`);
  const projectId = input.projectId === undefined ? cur.project_id : projectArg(input.projectId);
  const isRegex = input.isRegex === undefined ? cur.is_regex === 1 : Boolean(input.isRegex);
  const source = input.source === undefined ? cur.source : assertSource(String(input.source), isRegex);
  const target = input.target === undefined ? cur.target : assertTarget(String(input.target));
  if (source !== cur.source || (projectId ?? "") !== (cur.project_id ?? "")) {
    const dup = db
      .prepare("SELECT id FROM term_rule WHERE source = ? AND COALESCE(project_id, '') = ? AND id <> ?")
      .get(source, projectId ?? "", id) as { id: number } | undefined;
    if (dup) throw new TermError(`「${source}」在这个作用域里已经有了（#${dup.id}）`);
  }
  db.prepare(
    `UPDATE term_rule SET project_id = ?, source = ?, target = ?, tag = ?, is_regex = ?, enabled = ?, priority = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    projectId,
    source,
    target,
    String(input.tag ?? cur.tag ?? "自定义"),
    isRegex ? 1 : 0,
    input.enabled === undefined ? cur.enabled : input.enabled ? 1 : 0,
    Number.isFinite(input.priority) ? Number(input.priority) : cur.priority,
    now(),
    id,
  );
  invalidateTermRules();
  return listTermRules(db, projectId).find((r) => r.id === id)!;
}

export function deleteTermRule(id: number, db: Db = ensureMigrated()): void {
  const info = db.prepare("DELETE FROM term_rule WHERE id = ?").run(id);
  if (Number(info.changes) === 0) throw new TermError(`没有找到 #${id} 这条规则`);
  invalidateTermRules();
}

/** 本书里为某条全局规则建一条覆盖（默认复制全局的替换，可改）。 */
export function overrideForProject(
  globalId: number,
  projectId: string,
  input: Pick<TermInput, "target" | "enabled" | "tag"> = {},
  db: Db = ensureMigrated(),
): TermRow {
  const g = db.prepare(`${SELECT} WHERE id = ?`).get(globalId) as unknown as TermDbRow | undefined;
  if (!g) throw new TermError(`没有找到 #${globalId} 这条全局规则`);
  if (g.project_id) throw new TermError("#" + globalId + " 已经是一条本书规则，不需要再覆盖");
  const target = input.target === undefined ? g.target : assertTarget(input.target);
  return createTermRule(
    {
      projectId,
      source: g.source,
      target,
      tag: input.tag ?? `${g.tag ?? "自定义"}（本书覆盖）`,
      isRegex: g.is_regex === 1,
      enabled: input.enabled === false ? false : true,
      priority: g.priority,
    },
    db,
  );
}

/**
 * 恢复默认：
 * - `builtin`：只重置内置规则（内置=1 的行按默认表重建），自定义规则保留；
 * - `all`：清空该作用域，只留内置默认表。
 * 传 projectId 时只处理这本书的作用域。
 */
export function resetTermRules(mode: "builtin" | "all", db: Db = ensureMigrated(), projectId?: string | null): number {
  const pid = projectArg(projectId);
  const t = now();
  const ins = db.prepare(
    `INSERT INTO term_rule (project_id, source, target, tag, is_regex, enabled, builtin, priority, created_at, updated_at)
     VALUES (NULL, ?, ?, ?, 1, 1, 1, ?, ?, ?)`,
  );
  db.exec("BEGIN");
  try {
    if (pid) {
      // 单本作用域：只清这本书自己的覆盖规则，内置表是全局的，不动
      db.exec(`DELETE FROM term_rule WHERE project_id = '${pid.replace(/'/g, "''")}'`);
    } else if (mode === "all") {
      db.exec("DELETE FROM term_rule WHERE project_id IS NULL");
    } else {
      db.exec("DELETE FROM term_rule WHERE project_id IS NULL AND builtin = 1");
    }
    if (!pid) {
      BUILTIN_TERMS.forEach((r, i) => ins.run(r.source, r.target, r.tag, i + 1, t, t));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  invalidateTermRules();
  return listTermRules(db, pid).length;
}

export function previewTerms(
  text: string,
  db: Db = ensureMigrated(),
  projectId?: string | null,
): { output: string; hits: TermHit[]; count: number } {
  return previewRealia(text, termRules(projectId ?? null, db));
}
