import fs from "node:fs";
import { getDb, openDb, type Db } from "./driver.ts";
import { SCHEMA_PATH } from "../config/paths.ts";
import { BUILTIN_TERMS, BUILTIN_TERMS_VERSION } from "../chapters/realiaData.ts";

const SCHEMA_VERSION = 18;

let migrated = false;

/**
 * 幂等迁移：schema.sql 全部 IF NOT EXISTS，可反复执行。
 * 版本号写在 PRAGMA user_version 里，供后续增量迁移判断。
 */
export function migrate(db: Db = getDb(), opts: { quiet?: boolean } = {}): number {
  if (!fs.existsSync(SCHEMA_PATH)) {
    throw new Error(`schema.sql 不存在：${SCHEMA_PATH}`);
  }
  const sql = fs.readFileSync(SCHEMA_PATH, "utf8");

  const row = db.prepare("PRAGMA user_version").get() as
    | { user_version?: number }
    | undefined;

  // 老库的 term_rule 还没有 project_id 列，而 schema.sql 里的表达式索引要用到它：
  // 先补列，再执行 schema.sql，否则 CREATE INDEX 会报 "no such column: project_id"。
  addMissingColumns(db);
  db.exec(sql);
  upgradeTermRuleScope(db);
  seedTermRules(db);
  syncBuiltinTerms(db);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);

  const before = row?.user_version ?? 0;
  if (!opts.quiet && before !== SCHEMA_VERSION) {
    console.info(`[db] schema v${before} → v${SCHEMA_VERSION}`);
  }
  return SCHEMA_VERSION;
}

/** 进程内只跑一次，供 API 入口懒调用；schema 版本升级时会补跑一次 */
export function ensureMigrated(): Db {
  const db = getDb();
  if (!migrated) {
    migrate(db);
    migrated = true;
  } else {
    const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    if ((row?.user_version ?? 0) < SCHEMA_VERSION) migrate(db, { quiet: true });
  }
  return db;
}

export function openMigrated(file: string): Db {
  const db = openDb(file);
  migrate(db, { quiet: true });
  return db;
}

/**
 * 首次建库时把内置名词替换表写进 term_rule（之后所有修改都以表为准，页面可增删改）。
 * 只在表为空时执行，重复迁移不会覆盖用户改过的词表。
 */
function seedTermRules(db: Db): void {
  const row = db.prepare("SELECT COUNT(*) AS n FROM term_rule").get() as { n: number } | undefined;
  if ((row?.n ?? 0) > 0) return;
  const t = Date.now();
  const ins = db.prepare(
    `INSERT INTO term_rule (source, target, tag, is_regex, enabled, builtin, priority, created_at, updated_at)
     VALUES (?, ?, ?, 1, 1, 1, ?, ?, ?)`,
  );
  BUILTIN_TERMS.forEach((r, i) => {
    ins.run(r.source, r.target, r.tag, i + 1, t, t);
  });
}

/** 内置词表版本号存在 app_config 里，和用户配置放一起，不占 schema 版本。 */
const TERM_VERSION_KEY = "term_builtin_version";

function readTermVersion(db: Db): number {
  const row = db.prepare("SELECT value_json FROM app_config WHERE key = ?").get(TERM_VERSION_KEY) as
    | { value_json?: string }
    | undefined;
  if (!row?.value_json) return 0;
  try {
    const n = Number(JSON.parse(row.value_json));
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function writeTermVersion(db: Db, version: number): void {
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(TERM_VERSION_KEY, JSON.stringify(version), Date.now());
}

/**
 * 内置词表升级：版本落后的库按 source 合并新表。
 *
 * 规则：
 * - 新表里有、库里没有 → 插入（启用）；
 * - 两边都有、用户没改过（updated_at == created_at）→ 用新表的替换词/标签/顺序覆盖；
 * - 两边都有、用户改过 → 保留用户的改法，只跟着调 priority；
 * - 库里是内置、新表里已经删掉 → 删掉。
 * 用户自己加的规则和开关一律不动。
 */
function syncBuiltinTerms(db: Db): void {
  if (readTermVersion(db) === BUILTIN_TERMS_VERSION) return;
  const t = Date.now();
  const rows = db
    .prepare(
      `SELECT id, source, created_at, updated_at FROM term_rule
       WHERE project_id IS NULL AND builtin = 1`,
    )
    .all() as unknown as { id: number; source: string; created_at: number; updated_at: number }[];
  const bySource = new Map(rows.map((r) => [r.source, r]));
  const wanted = new Set(BUILTIN_TERMS.map((r) => r.source));

  const del = db.prepare("DELETE FROM term_rule WHERE id = ?");
  const upd = db.prepare("UPDATE term_rule SET target = ?, tag = ?, priority = ?, updated_at = ? WHERE id = ?");
  const ins = db.prepare(
    `INSERT INTO term_rule (project_id, source, target, tag, is_regex, enabled, builtin, priority, created_at, updated_at)
     VALUES (NULL, ?, ?, ?, 1, 1, 1, ?, ?, ?)`,
  );

  db.exec("BEGIN");
  try {
    for (const r of rows) {
      if (!wanted.has(r.source)) del.run(r.id);
    }
    BUILTIN_TERMS.forEach((r, i) => {
      const old = bySource.get(r.source);
      if (!old) {
        ins.run(r.source, r.target, r.tag, i + 1, t, t);
        return;
      }
      if (old.updated_at > old.created_at) return;
      upd.run(r.target, r.tag, i + 1, t, old.id);
    });
    writeTermVersion(db, BUILTIN_TERMS_VERSION);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** 老库补列：必须在执行 schema.sql 之前跑（schema 里可能有依赖新列的索引）。 */
function addMissingColumns(db: Db): void {
  // 老库的 term_rule 还没有 project_id 列，而 schema.sql 里的表达式索引要用到它：
  // 先补列，再执行 schema.sql，否则 CREATE INDEX 会报 "no such column: project_id"。
  addColumnIfMissing(db, "term_rule", "project_id", "TEXT REFERENCES project(id) ON DELETE CASCADE");
  // v16 → v17：章纲加「大结局章」标记，写完之后不再往后加正文
  addColumnIfMissing(db, "outline_chapter", "is_finale", "INTEGER NOT NULL DEFAULT 0");
  // v17 → v18：样板书参考（作者提供的快穿样板）+ 章纲自带通俗标题
  addColumnIfMissing(db, "project", "style_sample_id", "TEXT");
  addColumnIfMissing(db, "outline_chapter", "title", "TEXT");
}

function addColumnIfMissing(db: Db, table: string, column: string, ddl: string): void {
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined;
  if (!hasTable) return;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/**
 * 增量迁移：term_rule 加 project_id（v15 → v16）。
 * 老库只有全局词表，这里补列并把唯一索引换成「(作品, 原文)」表达式索引，
 * 让同一本书可以覆盖全局规则、不同书之间互不影响。
 */
function upgradeTermRuleScope(db: Db): void {
  const cols = db.prepare("PRAGMA table_info(term_rule)").all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "project_id")) {
    db.exec("ALTER TABLE term_rule ADD COLUMN project_id TEXT REFERENCES project(id) ON DELETE CASCADE");
  }
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_term_rule_source'").get() as
    | { name: string }
    | undefined;
  if (idx) db.exec("DROP INDEX idx_term_rule_source");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_term_rule_scope_source ON term_rule(COALESCE(project_id, ''), source)");
}
