import type { Db } from "../db/driver.ts";
import { now } from "../util/id.ts";

/**
 * 重写/修订后重新落状态卡：先把这一章在物品 history 里的旧记录清掉。
 * registerItems 只「补写本章出现的物品」，正文里已经删掉的物品不会自己消失，
 * 旧记录会和上一章的 lost 状态对不上，变成永远修不好的「物品复活」冲突。
 *
 * 凡是「删掉某章状态卡」的地方（手改正文后派生刷新、结算回滚、台账修正）
 * 都要同时调用这里，否则 story_fact 里会留下该章已经不成立的持有记录。
 */
export function pruneItemsAtChapter(projectId: string, chapterIdx: number, db: Db): void {
  let rows: { id: string; value_json: string }[] = [];
  try {
    rows = db
      .prepare(`SELECT id, value_json FROM story_fact WHERE project_id = ? AND kind = 'item'`)
      .all(projectId) as unknown as typeof rows;
  } catch {
    return;
  }
  const t = now();
  for (const row of rows) {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(row.value_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const history = Array.isArray(value.history)
      ? (value.history as { chapter: number; status: string; holder?: string | null }[])
      : [];
    if (!history.some((h) => h.chapter === chapterIdx)) continue;
    const kept = history.filter((h) => h.chapter !== chapterIdx);
    const last = kept[kept.length - 1];
    const next = {
      ...value,
      history: kept,
      firstChapter: kept.length ? Math.min(...kept.map((h) => h.chapter)) : value.firstChapter,
      lastChapter: last ? last.chapter : value.lastChapter,
      lastStatus: last ? last.status : value.lastStatus,
    };
    try {
      db.prepare(`UPDATE story_fact SET value_json = ?, updated_at = ? WHERE id = ?`).run(
        JSON.stringify(next),
        t,
        row.id,
      );
    } catch {
      /* 单条失败不影响其余 */
    }
  }
}
