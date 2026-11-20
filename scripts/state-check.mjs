import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `novel-state-${Date.now()}.db`);
const driver = await import("../src/core/db/driver.ts");
driver.backupTo(tmp);
driver.closeDb();
process.env.NOVEL_DB = tmp;
process.env.NOVEL_LLM_BASE_URL = "http://127.0.0.1:3999/v1";
process.env.NOVEL_LLM_API_KEY = "test";
process.env.NOVEL_LLM_MODEL = "mock";

const proj = "01M7QPH32ACN44SJP7AY9M4VE6";
const db = driver.openDb();
const row = db.prepare("SELECT content FROM chapter WHERE project_id=? AND chapter_idx=19").get(proj);
const text = row.content;
const m = text.match(/[^。\n]{0,18}\d[^。\n]{0,18}/);
if (!m) throw new Error("no digit sentence");
const quote = m[0];
const value = Number(quote.match(/\d+/)[0]);

const payload = JSON.stringify({
  numbers: [{ metric: "积分", value, quote }],
  items: [],
  threads: [],
  facts: [],
});

const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "x",
        choices: [{ index: 0, message: { role: "assistant", content: payload }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }),
    );
  });
});
await new Promise((r) => srv.listen(3999, "127.0.0.1", r));

const state = await import("../src/core/state/state.ts");
const st = await state.extractChapterState(proj, 19, db, { force: true });
console.log("extracted:", JSON.stringify(st));

const block = state.renderStateBlock(proj, 20, db);
console.log("block:", block);

const before = state.getStateBefore(proj, 20, db);
console.log("merged numbers:", JSON.stringify(before?.numbers));

const again = await state.extractChapterState(proj, 19, db);
console.log("cached same:", JSON.stringify(again) === JSON.stringify(st));

srv.close();
db.close();
fs.unlinkSync(tmp);
