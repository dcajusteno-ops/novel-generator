import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";

const dbFile = path.join(os.tmpdir(), `novel-settle-rb-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { settleChapter, collectSettleDrift } = await import("../src/core/chapters/settle.ts");
const { saveContract } = await import("../src/core/outline/contract.ts");

const db = openDb();
migrate(db);
const P = "PRB";
const t = Date.now();
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '结算回滚测试', 'writing', 'body', 5, 2000, ?, ?)`,
).run(P, t, t);

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(20);
// 正文里故意不写「积分：1200」这种可被数值直改命中的句子（写成汉字读法），
// 这样本用例才会走到「模型补丁对不平 → 回滚」的路径；数值直改的正向覆盖在 tests/settleSweep.test.ts。
const base = "他把面板按灭，账上还剩一千二。" + PAD;
for (const idx of [1, 2]) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 400, 'generated', 1, ?, ?)`,
  ).run(`RC${idx}`, P, idx, `第${idx}章`, base, t, t);
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    `RC${idx}`,
    P,
    idx,
    JSON.stringify({ numbers: [{ metric: "积分", value: 1200, quote: "当前总积分：1200" }], items: [], threads: [], facts: [] }),
    createHash("sha1").update(base).digest("hex"),
    t,
  );
  saveContract(P, "chapter", idx, { numbersAfter: [{ metric: "积分", value: 500 }] }, [], db);
}

// 假 LLM：状态抽取与句子修补两个 stage 分开应答
let mode: "rollback" | "settle" = "rollback";
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let sys = "";
    try {
      sys = String((JSON.parse(body || "{}") as { messages?: { content?: string }[] }).messages?.[0]?.content ?? "");
    } catch {
      sys = "";
    }
    let content: string;
    if (sys.includes("状态记录员")) {
      const value = mode === "settle" ? 500 : 1200;
      content = JSON.stringify({
        numbers: [{ metric: "积分", value, quote: `当前总积分：${value}` }],
        items: [],
        timeLeft: [],
        threads: [],
        facts: [],
      });
    } else {
      content = JSON.stringify(
        mode === "settle"
          ? { picks: [{ id: 0, replace: "他打开面板，当前总积分：500。" }], note: "改成契约值" }
          : { picks: [{ id: 0, replace: "他顿了顿，当前总积分：1200。" }], note: "只加了动作，数值没动" },
      );
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "mock",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 20 },
      }),
    );
  });
});
await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
const port = (srv.address() as { port: number }).port;
db.prepare("INSERT INTO app_config (key, value_json, updated_at) VALUES ('llm', ?, ?)").run(
  JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "mock", apiKey: "x" }),
  t,
);

test("补丁没对平时回滚：正文、版本、状态卡都还原，并标 needs_review", async () => {
  mode = "rollback";
  const before = db.prepare("SELECT content, current_version FROM chapter WHERE project_id=? AND chapter_idx=1").get(P) as {
    content: string;
    current_version: number;
  };
  const versionsBefore = (db.prepare("SELECT COUNT(*) n FROM chapter_version WHERE chapter_id='RC1'").get() as { n: number }).n;

  const r = await settleChapter(P, 1, {}, db);
  assert.equal(r.status, "unresolved", JSON.stringify(r));
  assert.match(r.note ?? "", /回滚/);

  const after = db.prepare("SELECT content, current_version, status FROM chapter WHERE project_id=? AND chapter_idx=1").get(P) as {
    content: string;
    current_version: number;
    status: string;
  };
  assert.equal(after.content, before.content, "正文应回滚干净");
  assert.equal(after.current_version, before.current_version, "版本号应还原");
  assert.equal(after.status, "needs_review");
  const versionsAfter = (db.prepare("SELECT COUNT(*) n FROM chapter_version WHERE chapter_id='RC1'").get() as { n: number }).n;
  assert.equal(versionsAfter, versionsBefore, "不应留下 repair 版本");
  const stateRows = (db.prepare("SELECT COUNT(*) n FROM chapter_state WHERE chapter_id='RC1'").get() as { n: number }).n;
  assert.equal(stateRows, 0, "过期状态卡应删除，等下次重抽");
});

test("补丁把值改对后：结算通过、保留补丁与版本、偏差清零", async () => {
  mode = "settle";
  const r = await settleChapter(P, 2, {}, db);
  assert.equal(r.status, "settled", JSON.stringify(r));
  assert.equal(r.changed, true);
  assert.deepEqual(collectSettleDrift(P, 2, db), []);

  const after = db.prepare("SELECT content, current_version FROM chapter WHERE project_id=? AND chapter_idx=2").get(P) as {
    content: string;
    current_version: number;
  };
  assert.ok(after.content.includes("当前总积分：500"));
  assert.equal(after.current_version, 2);
  const v = db.prepare("SELECT source, note FROM chapter_version WHERE chapter_id='RC2' AND version=2").get() as
    | { source: string; note: string }
    | undefined;
  assert.equal(v?.source, "repair");
});

test.after(() => {
  srv.close();
  db.close();
});
