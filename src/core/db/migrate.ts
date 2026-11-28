import fs from "node:fs";
import { getDb, openDb, type Db } from "./driver.ts";
import { SCHEMA_PATH } from "../config/paths.ts";
import { BUILTIN_TERMS } from "../chapters/realiaData.ts";

const SCHEMA_VERSION = 16;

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

/** 老库补列：必须在执行 schema.sql 之前跑（schema 里可能有依赖新列的索引）。 */
function addMissingColumns(db: Db): void {
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'term_rule'")
    .get() as { name: string } | undefined;
  if (!hasTable) return;
  const cols = db.prepare("PRAGMA table_info(term_rule)").all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "project_id")) {
    db.exec("ALTER TABLE term_rule ADD COLUMN project_id TEXT REFERENCES project(id) ON DELETE CASCADE");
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
