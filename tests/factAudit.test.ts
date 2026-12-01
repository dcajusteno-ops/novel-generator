import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-factaudit-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { auditFacts } = await import("../src/core/continuity/factAudit.ts");
const { persistState } = await import("../src/core/state/state.ts");
const { createHash } = await import("node:crypto");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PF";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '事实对账测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, t, t);

const PAD = "他继续赶路，风从耳边掠过，脚下的石阶一节节向后退去。".repeat(8);
const bodies: Record<number, string> = {
  1: "安神铃碎了，他把碎片收进盒子里。" + PAD,
  2: "他拿出安神铃，铃身完好。" + PAD,
  3: "玉佩已经丢了，他空着手。" + PAD,
  4: "他找回玉佩，重新挂在腰间。" + PAD,
};
for (const [idx, content] of Object.entries(bodies)) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 400, 'generated', 1, ?, ?)`,
  ).run(`C${idx}`, P, Number(idx), `第${idx}章`, content, t, t);
}

function state(idx: number, items: { name: string; status: string; quote?: string }[]) {
  // text_hash 必须与正文一致，否则过期状态卡会被对账忽略
  const hash = createHash("sha1").update(bodies[idx]!).digest("hex");
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET state_json = excluded.state_json, text_hash = excluded.text_hash`,
  ).run(`C${idx}`, P, idx, JSON.stringify({ numbers: [], items, threads: [], facts: [] }), hash, t);
}
state(1, [{ name: "安神铃", status: "destroyed", quote: "安神铃碎了" }]);
state(2, [{ name: "安神铃", status: "held", quote: "他拿出安神铃" }]);
state(3, [{ name: "玉佩", status: "lost", quote: "玉佩已经丢了" }]);
state(4, [{ name: "玉佩", status: "held", quote: "他找回玉佩" }]);

function contract(idx: number, taskKey: string, status: string) {
  db.prepare(
    `INSERT INTO outline_contract (id, project_id, scope, ref_idx, contract_json, status, errors_json, created_at, updated_at)
     VALUES (?, ?, 'chapter', ?, ?, 'ok', '[]', ?, ?)`,
  ).run(`OC${idx}`, P, idx, JSON.stringify({ taskProgress: [{ key: taskKey, status }] }), t, t);
}
contract(1, "当众承认", "done");
contract(2, "当众承认", "done");

for (const [name, aliases] of [
  ["刘强", ["强哥"]],
  ["周海涛", ["强哥"]],
] as [string, string[]][]) {
  db.prepare(
    `INSERT INTO story_fact (id, project_id, kind, key, value_json, chapter_idx, locked, source, created_at, updated_at)
     VALUES (?, ?, 'person', ?, ?, 0, 1, 'book-contract', ?, ?)`,
  ).run(`F-${name}`, P, name, JSON.stringify({ aliases }), t, t);
}

test("items: destroyed 后又 held 且没写找回 → 报错", () => {
  const issues = auditFacts(P, db, { from: 1, to: 2 });
  const hit = issues.find((i) => i.type === "物品" && i.description.includes("安神铃"));
  assert.ok(hit, "应报安神铃复活");
  assert.equal(hit!.severity, "error");
  assert.deepEqual(hit!.chapters, [1, 2]);
});

test("items: 正文写了找回 → 不报", () => {
  const issues = auditFacts(P, db, { from: 3, to: 4 });
  assert.ok(!issues.some((i) => i.type === "物品" && i.description.includes("玉佩")), "找回玉佩不应报");
});

test("tasks: 连续两章都标 done → 视为同一次完成的重复登记，不报", () => {
  const a = auditFacts(P, db);
  assert.ok(
    !a.some((i) => i.type === "任务" && i.description.includes("当众承认")),
    "连续章标 done 是章纲 stateAfter 的重复登记，不该报任务重复完成",
  );
});

test("tasks: 中间断开又标 done → 报错，且 id 稳定", () => {
  // 第 8 章再完成一次同一任务，与第 1–2 章断开 → 真的是完成了两次
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, 8, '第8章', ?, 400, 'generated', 1, ?, ?)`,
  ).run("C8", P, "当众承认之后，他又把这事说了一遍。" + PAD, t, t);
  contract(8, "当众承认", "done");

  const a = auditFacts(P, db);
  const hit = a.find((i) => i.type === "任务" && i.description.includes("当众承认"));
  assert.ok(hit, "应报任务重复完成");
  assert.equal(hit!.severity, "error");
  assert.deepEqual(hit!.chapters, [1, 2, 8]);
  const b = auditFacts(P, db);
  assert.equal(b.find((i) => i.type === "任务")!.id, hit!.id);
});

test("people: 同一别名登记给两个人 → warn", () => {
  const issues = auditFacts(P, db);
  const hit = issues.find((i) => i.type === "人物" && i.description.includes("强哥"));
  assert.ok(hit, "应报别名冲突");
  assert.equal(hit!.severity, "warn");
});

test("inventory: 中间章没抽到物品，也能按 story_fact history 发现复得", () => {
  // 第 5 章碎玉丢失，第 7 章又持有，第 6 章没有抽到碎玉——旧逻辑会漏
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES ('C5', ?, 5, '第5章', ?, 400, 'generated', 1, ?, ?)`,
  ).run(P, "碎玉掉进河里，他空手离开。" + PAD, t, t);
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES ('C6', ?, 6, '第6章', ?, 400, 'generated', 1, ?, ?)`,
  ).run(P, "他一夜没睡，天亮了继续走。" + PAD, t, t);
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES ('C7', ?, 7, '第7章', ?, 400, 'generated', 1, ?, ?)`,
  ).run(P, "碎玉还在他手里，他掂了掂。" + PAD, t, t);
  persistState(P, 5, { numbers: [], items: [{ name: "碎玉", status: "lost", quote: "碎玉掉进河里" }], threads: [], facts: [] } as never, "碎玉掉进河里，他空手离开。" + PAD, db);
  persistState(P, 7, { numbers: [], items: [{ name: "碎玉", status: "held", quote: "碎玉还在他手里" }], threads: [], facts: [] } as never, "碎玉还在他手里，他掂了掂。" + PAD, db);
  const issues = auditFacts(P, db, { from: 5, to: 7 });
  const hit = issues.find((i) => i.type === "物品" && i.description.includes("碎玉"));
  assert.ok(hit, "跨过第 6 章的复得也应报");
  assert.deepEqual(hit!.chapters, [5, 7]);
});
