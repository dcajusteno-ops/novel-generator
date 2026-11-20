import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("data/novel.db");
const proj = "01M7QPH32ACN44SJP7AY9M4VE6";
const idx = Number(process.argv[2] ?? 17);
const kw = process.argv[3] ?? "云澈|韩澈";
const c = db
  .prepare("SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?")
  .get(proj, idx).content;
const re = new RegExp(`[^。\\n]{0,40}(${kw})[^。\\n]{0,40}`, "g");
for (const m of c.matchAll(re)) console.log(m[0], "\n---");
db.close();
