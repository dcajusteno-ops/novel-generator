import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const dbFile = path.join(os.tmpdir(), `novel-factreview-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { reviewFactsByCandidates } = await import("../src/core/continuity/factReview.ts");

const db = openDb();
migrate(db);
const P = "PRV";
const t = Date.now();
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '事实候选测试', 'writing', 'body', 5, 1000, ?, ?)`,
).run(P, t, t);

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(10);
const bodies: Record<number, string> = {
  1: "他把玉佩收进怀里，转身离开。" + PAD,
  2: "他把玉佩收进怀里，转身离开。" + PAD,
};
for (const idx of [1, 2]) {
  const content = bodies[idx]!;
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 400, 'generated', 1, ?, ?)`,
  ).run(`RC${idx}`, P, idx, `第${idx}章`, content, t, t);
  db.prepare(
    `INSERT INTO chapter_summary (chapter_id, project_id, chapter_idx, l1, l2, mood, created_at)
     VALUES (?, ?, ?, ?, ?, '冷', ?)`,
  ).run(`RC${idx}`, P, idx, `第${idx}章：他带着玉佩离开。`, `第${idx}章经过：他收好玉佩。`, t);
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
     VALUES (?, ?, ?, ?, 'h', ?)`,
  ).run(
    `RC${idx}`,
    P,
    idx,
    JSON.stringify({ numbers: [{ metric: "积分", value: idx === 1 ? 100 : 50, quote: "当前总积分" }], items: [{ name: "玉佩", status: "held" }], threads: [], facts: [] }),
    t,
  );
}

let mode: "confirm" | "none" = "confirm";
let candidateCalls = 0;
let confirmCalls = 0;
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
    if (sys.includes("连续性编辑")) {
      candidateCalls += 1;
      content = JSON.stringify({
        candidates: mode === "confirm" ? [{ type: "物品", chapters: [1, 2], reason: "玉佩状态需要核对" }] : [],
      });
    } else {
      confirmCalls += 1;
      content = JSON.stringify({
        confirmed: [
          {
            severity: "error",
            type: "物品",
            chapters: [1, 2],
            description: "玉佩第1章收起，第2章又凭空出现在怀里。",
            suggestion: "补一句取回过程。",
            evidence: [{ chapter: 1, quote: "他把玉佩收进怀里，转身离开。" }],
          },
        ],
      });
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

test("有候选 → 二次确认并按原文证据落地；2 次调用", async () => {
  mode = "confirm";
  candidateCalls = 0;
  confirmCalls = 0;
  const r = await reviewFactsByCandidates(P, { from: 1, to: 2 }, {}, db);
  assert.equal(r.calls, 2);
  assert.equal(candidateCalls, 1);
  assert.equal(confirmCalls, 1);
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0]!.type, "物品");
  assert.deepEqual(r.issues[0]!.chapters, [1, 2]);
  assert.match(r.issues[0]!.evidence![0]!.quote, /玉佩/);
});

test("无候选 → 不再调第二次", async () => {
  mode = "none";
  candidateCalls = 0;
  confirmCalls = 0;
  const r = await reviewFactsByCandidates(P, { from: 1, to: 2 }, {}, db);
  assert.equal(r.calls, 1);
  assert.equal(candidateCalls, 1);
  assert.equal(confirmCalls, 0);
  assert.equal(r.issues.length, 0);
});

test.after(() => {
  srv.close();
  db.close();
});
