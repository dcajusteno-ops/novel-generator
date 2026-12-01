import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { summarizeChapter } from "./summary.ts";
import { extractChapterState } from "../state/state.ts";
import { pruneItemsAtChapter } from "../state/itemHistory.ts";
import { indexDoc } from "../db/fts.ts";

/**
 * 正文变动后的派生数据刷新（手改 / 修订 / 单章重写都走这里）。
 *
 * 不刷新会留下什么：
 * - 旧摘要继续进后续章节上下文 → 模型按过时事实写；
 * - 旧状态卡继续当权威数值 → 矛盾被固化；
 * - 台账缓存仍认为「这章没变」→ 不重抽；
 * - FTS 索引还是旧正文 → 检索定位到已删除的句子。
 */
export async function refreshChapterDerived(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal; summary?: boolean; state?: boolean } = {},
): Promise<{ summary: boolean; state: boolean }> {
  const ch = db
    .prepare(
      `SELECT title, content, word_count FROM chapter WHERE project_id = ? AND chapter_idx = ?`,
    )
    .get(projectId, chapterIdx) as { title: string; content: string; word_count: number } | undefined;
  if (!ch || ch.word_count <= 200 || ch.content.trim().length <= 200) {
    // 还没正文：把可能残留的派生数据清掉，避免下一章读到上一版的摘要/状态
    db.prepare(`DELETE FROM chapter_summary WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
    db.prepare(`DELETE FROM chapter_state WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
    pruneItemsAtChapter(projectId, chapterIdx, db);
    db.prepare(`DELETE FROM chapter_fact WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
    db.prepare(`DELETE FROM ledger_extract_cache WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
    return { summary: false, state: false };
  }

  db.prepare(`DELETE FROM chapter_summary WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
  db.prepare(`DELETE FROM chapter_state WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
  pruneItemsAtChapter(projectId, chapterIdx, db);
  db.prepare(`DELETE FROM chapter_fact WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
  db.prepare(`DELETE FROM ledger_extract_cache WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
  indexDoc(db, {
    projectId,
    docKind: "chapter",
    refId: String(chapterIdx),
    title: ch.title,
    text: ch.content,
  });

  const wantSummary = opts.summary !== false;
  const wantState = opts.state !== false;
  let summaryOk = false;
  let stateOk = false;
  if (wantSummary) {
    summaryOk = (await summarizeChapter(projectId, chapterIdx, db).catch(() => null)) !== null;
  }
  if (wantState) {
    stateOk =
      (await extractChapterState(projectId, chapterIdx, db, { signal: opts.signal, force: true }).catch(() => null)) !==
      null;
  }
  return { summary: summaryOk, state: stateOk };
}
