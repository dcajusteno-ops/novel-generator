import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-chain-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { buildChain, planChain, applyChainPlan } = await import("../src/core/continuity/chainPlan.ts");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "CHAIN";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '链测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, t, t);

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(20);
const contents: Record<number, string> = {
  1:
    "他打开面板，当前积分：1000。" +
    "过了一会儿，当前积分：900。" +
    PAD +
    "系统又弹了一次。当前积分：900。" +
    PAD,
  2: "面板刷新，当前积分：950。" + PAD,
  4: "他查了账户，当前积分：5000。" + PAD,
};
for (const [idx, content] of Object.entries(contents)) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 600, 'generated', 1, ?, ?)`,
  ).run(`C${idx}`, P, Number(idx), `第${idx}章`, content, t, t);
}

test("buildChain 汇总每章终值并在缺章处断开", () => {
  const chain = buildChain(P, "积分", db);
  assert.deepEqual(
    chain.chapters.map((c) => c.chapter),
    [1, 2, 4],
  );
  assert.equal(chain.chapters[0]!.canonical, 900);
  assert.equal(chain.chapters[1]!.canonical, 950);
  assert.equal(chain.defaultAnchor, 4);
  const plan = planChain(chain);
  assert.equal(plan.anchorChapter, 4);
  assert.ok(plan.warnings.some((w) => w.message.includes("断开")));
});

test("planChain 只在连续段内对齐，且只改章末余额不动历史数字", () => {
  const plan = planChain(buildChain(P, "积分", db));
  // 段 [1,2] 以第 2 章 950 为准：第 1 章章末 900 → 950，更早的 1000 保持原样
  const tos = plan.edits.map((e) => e.to.join(","));
  assert.ok(tos.includes("950"));
  assert.ok(plan.edits.every((e) => e.quote.includes("900")));
  assert.ok(plan.edits.every((e) => !e.to.includes(1050)));
  assert.ok(plan.warnings.some((w) => w.message.includes("历史余额未改动")));
  // 第 4 章在缺口另一端，不应被改成 950
  assert.ok(plan.edits.every((e) => e.chapter !== 4));
});

test("applyChainPlan 改完所有同句重复出现，并写可回滚的修订版本", () => {
  const plan = planChain(buildChain(P, "积分", db));
  const res = applyChainPlan(P, plan, db);
  assert.equal(res.rejected, 0);
  assert.ok(res.applied >= 2);
  const row = db.prepare("SELECT content, current_version FROM chapter WHERE id = 'C1'").get() as {
    content: string;
    current_version: number;
  };
  assert.ok(row.content.includes("当前积分：1000"));
  assert.ok(!row.content.includes("当前积分：900"));
  assert.equal(row.content.split("当前积分：950").length - 1, 2);
  assert.equal(row.current_version, 2);
  const versions = db
    .prepare("SELECT COUNT(*) AS n FROM chapter_version WHERE chapter_id = 'C1' AND source = 'repair'")
    .get() as { n: number };
  assert.equal(versions.n, 1);
  // 对齐后再生成方案应为空
  const again = planChain(buildChain(P, "积分", db));
  assert.equal(again.edits.length, 0);
});
