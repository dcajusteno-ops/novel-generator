import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { DB_PATH, DATA_DIR } from "../config/paths.ts";

export type Db = DatabaseSync;

const cache = new Map<string, Db>();

function applyPragmas(db: Db): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA temp_store = MEMORY");
}

/**
 * 打开（或复用）数据库连接。
 * Web 进程与 MCP 进程会各自持有一个连接，靠 WAL + busy_timeout 共存。
 */
export function openDb(file: string = DB_PATH): Db {
  const key = path.resolve(file);
  const hit = cache.get(key);
  if (hit) return hit;

  if (key !== ":memory:") {
    fs.mkdirSync(path.dirname(key), { recursive: true });
  }
  const db = new DatabaseSync(key);
  applyPragmas(db);
  cache.set(key, db);
  return db;
}

export function getDb(): Db {
  return openDb(DB_PATH);
}

export function closeDb(file: string = DB_PATH): void {
  const key = path.resolve(file);
  const hit = cache.get(key);
  if (!hit) return;
  try {
    hit.close();
  } catch {
    /* ignore */
  }
  cache.delete(key);
}

/** 备份（node:sqlite 没有 backup()，用 VACUUM INTO） */
export function backupTo(target?: string): string {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = target ?? path.join(DATA_DIR, `backup-${stamp}.db`);
  const db = getDb();
  // VACUUM INTO 不接受参数绑定，路径需转义单引号
  db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  return out;
}
