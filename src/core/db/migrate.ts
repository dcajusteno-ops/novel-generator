import fs from "node:fs";
import { getDb, openDb, type Db } from "./driver.ts";
import { SCHEMA_PATH } from "../config/paths.ts";

const SCHEMA_VERSION = 10;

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

  db.exec(sql);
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
