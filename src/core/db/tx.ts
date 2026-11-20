import type { Db } from "./driver.ts";

/**
 * 短事务。禁止在事务内调用 LLM / fetch —— 会把 WAL 写锁抱死，
 * 另一个进程（MCP 或 Web）会撞 busy_timeout。
 */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 回滚失败说明事务已不在，忽略 */
    }
    throw err;
  }
}
