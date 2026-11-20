/**
 * 回滚「数值台账修正」：把每章恢复到该次台账修改之前的版本。
 * 台账滚算在这本书上给出了负数余额（-300 / -153,100 等），明显不可信，
 * 因此撤掉整批自动改数，后续交给定点修复逐条处理。
 */
import { DatabaseSync } from "node:sqlite";
import { tx } from "../src/core/db/tx.ts";

const db = new DatabaseSync("data/novel.db");
const proj = "01M7QPH32ACN44SJP7AY9M4VE6";

const rows = db
  .prepare(
    `SELECT cv.id AS vid, cv.chapter_id, cv.version, c.chapter_idx
       FROM chapter_version cv JOIN chapter c ON c.id = cv.chapter_id
      WHERE c.project_id = ? AND cv.note LIKE '数值台账修正%'
      ORDER BY c.chapter_idx, cv.version`,
  )
  .all(proj);

let restored = 0;
let skipped = 0;
tx(db, () => {
  for (const r of rows) {
    const prev = db
      .prepare(
        `SELECT version, content, word_count FROM chapter_version
          WHERE chapter_id = ? AND version < ? ORDER BY version DESC LIMIT 1`,
      )
      .get(r.chapter_id, r.version);
    if (!prev) {
      skipped++;
      continue;
    }
    db.prepare(
      `UPDATE chapter SET content = ?, word_count = ?, status = 'needs_review',
              current_version = ?, updated_at = ? WHERE id = ?`,
    ).run(prev.content, prev.word_count, prev.version, Date.now(), r.chapter_id);
    db.prepare(`DELETE FROM chapter_version WHERE id = ?`).run(r.vid);
    restored++;
  }
});

const ch5 = db
  .prepare(
    `SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = 5`,
  )
  .get(proj).content;
const m = ch5.match(/[^。\n]{0,20}(积分|余额)[^。\n]{0,20}/g) || [];
console.log(JSON.stringify({ restored, skipped, ch5: m.slice(0, 2) }, null, 2));
db.close();
