import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";

/**
 * 版本历史别无限涨：每章默认保留最近 40 个版本（含最近一次 gen/repair），
 * 更早的按 version 升序删除。删掉的只是历史快照，不影响当前正文。
 */
export function pruneChapterVersions(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  keep = 40,
): number {
  const limit = Math.max(5, Math.min(200, Math.floor(keep)));
  const row = db
    .prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as { id: string } | undefined;
  if (!row) return 0;
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM chapter_version WHERE chapter_id = ?`).get(row.id) as { n: number }
  ).n;
  if (total <= limit) return 0;
  const cut = db
    .prepare(
      `SELECT version FROM chapter_version WHERE chapter_id = ? ORDER BY version DESC LIMIT 1 OFFSET ?`,
    )
    .get(row.id, limit - 1) as { version: number } | undefined;
  if (!cut) return 0;
  const info = db.prepare(`DELETE FROM chapter_version WHERE chapter_id = ? AND version < ?`).run(row.id, cut.version);
  return Number(info.changes ?? 0);
}
