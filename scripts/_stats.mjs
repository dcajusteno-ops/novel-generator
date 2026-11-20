import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("data/novel.db");
const proj = "01M7QPH32ACN44SJP7AY9M4VE6";
const stats = db
  .prepare(
    `SELECT count(*) n, min(word_count) minw, max(word_count) maxw, sum(word_count) sumw,
            sum(CASE WHEN word_count < 300 THEN 1 ELSE 0 END) tiny
       FROM chapter WHERE project_id = ?`,
  )
  .get(proj);
const vers = db
  .prepare(
    `SELECT count(*) n, count(DISTINCT chapter_id) chapters FROM chapter_version cv
       JOIN chapter c ON c.id = cv.chapter_id WHERE c.project_id = ?`,
  )
  .get(proj);
const repairs = db
  .prepare(
    `SELECT count(*) n FROM chapter_version cv JOIN chapter c ON c.id = cv.chapter_id
      WHERE c.project_id = ? AND cv.source = 'repair'`,
  )
  .get(proj);
const states = db.prepare("SELECT count(*) n FROM chapter_state WHERE project_id = ?").get(proj);
const events = db.prepare("SELECT count(*) n FROM ledger_event WHERE project_id = ?").get(proj);
const ignores = db
  .prepare("SELECT value_json FROM app_config WHERE key = ?")
  .get(`audit_ignored:${proj}`);
const report = JSON.parse(
  db.prepare("SELECT value_json FROM app_config WHERE key = ?").get(`audit_report:${proj}`).value_json,
);
console.log(
  JSON.stringify({ stats, vers, repairs, states, events, ignored: ignores ? JSON.parse(ignores.value_json).length : 0, report: report.summary }, null, 2),
);
db.close();
