import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const dbFile = path.join(os.tmpdir(), `novel-settle-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { collectSettleDrift, settleChapter, getSettleResult } = await import("../src/core/chapters/settle.ts");
const { saveContract } = await import("../src/core/outline/contract.ts");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PS";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '章末结算测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, t, t);

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(12);
const contents: Record<number, string> = {
  1: "他打开面板，当前总积分：1200。他收起面板继续赶路。" + PAD,
  2: "面板闪了一下，当前总积分：-500。他皱起眉头继续走。" + PAD,
  3: "他清点战利品，当前总积分：1200。他准备进城。" + PAD,
};
for (const [idx, content] of Object.entries(contents)) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 400, 'generated', 1, ?, ?)`,
  ).run(`SC${idx}`, P, Number(idx), `第${idx}章`, content, t, t);
}
function sha1(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}
function seedState(idx: number, numbers: { metric: string; value: number; quote: string }[]) {
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET state_json = excluded.state_json, text_hash = excluded.text_hash`,
  ).run(`SC${idx}`, P, idx, JSON.stringify({ numbers, items: [], threads: [], facts: [] }), sha1(contents[idx]!), t);
}
seedState(3, [{ metric: "积分", value: 1200, quote: "当前总积分：1200" }]);

// 章 3 契约要求章末积分 500，状态卡却是 1200
saveContract(P, "chapter", 3, { numbersAfter: [{ metric: "积分", value: 500 }] }, [], db);

test("契约偏差：状态卡 1200 与章纲 500 不一致，被报为 contract 类偏差", () => {
  const drift = collectSettleDrift(P, 3, db);
  assert.ok(drift.some((d) => d.kind === "contract" && /500/.test(d.message) && /1200/.test(d.message)), JSON.stringify(drift));
});

test("规则偏差：负余额进入 rule 类偏差，且带证据", () => {
  const drift = collectSettleDrift(P, 2, db);
  const rule = drift.filter((d) => d.kind === "rule");
  assert.ok(rule.length >= 1, JSON.stringify(drift));
  assert.ok(rule.some((d) => /负数/.test(d.message)), JSON.stringify(rule));
  assert.ok(rule.some((d) => (d.evidence ?? []).length > 0), "rule drift should carry evidence");
});

test("干净章：没有契约偏差与规则 error 时返回空", () => {
  assert.deepEqual(collectSettleDrift(P, 1, db), []);
});

test("没有可用模型时结算跳过，不改正文也不误标状态", async () => {
  const before = db.prepare("SELECT content FROM chapter WHERE project_id=? AND chapter_idx=3").get(P) as { content: string };
  const r = await settleChapter(P, 3, {}, db);
  assert.equal(r.status, "skipped", JSON.stringify(r));
  const after = db.prepare("SELECT content, status FROM chapter WHERE project_id=? AND chapter_idx=3").get(P) as {
    content: string;
    status: string;
  };
  assert.equal(after.content, before.content);
  assert.equal(after.status, "generated");
});

test("结算结果落库，章节详情可直接读到状态与偏差", async () => {
  const stored = getSettleResult(P, 3, db);
  assert.ok(stored, "skip 也应留下一次结算记录");
  assert.equal(stored!.status, "skipped");
  assert.ok(stored!.note.length > 0);

  // 章 1 状态卡与正文一致：结算走 clean，且落库为 clean / 无偏差
  seedState(1, [{ metric: "积分", value: 1200, quote: "当前总积分：1200" }]);
  const r = await settleChapter(P, 1, {}, db);
  assert.equal(r.status, "clean", JSON.stringify(r));
  const clean = getSettleResult(P, 1, db);
  assert.equal(clean?.status, "clean");
  assert.deepEqual(clean?.drift, []);
});

test("结算历史按时间倒序保留，且最多 20 条", async () => {
  const { getSettleHistory, saveSettleResult } = await import("../src/core/chapters/settle.ts");
  // 上面已对第 1 章 clean 过一次；再写两次，历史应为 3 条且最新在前
  saveSettleResult(P, 1, { chapterIdx: 1, before: [], after: ["测试偏差"], status: "unresolved", changed: false, note: "第二次" }, db);
  saveSettleResult(P, 1, { chapterIdx: 1, before: [], after: [], status: "clean", changed: false, note: "第三次" }, db);
  const hist = getSettleHistory(P, 1, db);
  assert.equal(hist.length, 3, JSON.stringify(hist));
  assert.equal(hist[0].note, "第三次");
  assert.equal(hist[1].status, "unresolved");
  assert.equal(hist[2].status, "clean");

  // 超过 20 次后裁剪到 20
  for (let i = 0; i < 22; i++) {
    saveSettleResult(P, 1, { chapterIdx: 1, before: [], after: [], status: "clean", changed: false, note: `压测 ${i}` }, db);
  }
  const capped = getSettleHistory(P, 1, db, 50);
  assert.equal(capped.length, 20, `history should be capped at 20, got ${capped.length}`);
  assert.equal(capped[0].note, "压测 21");
});

test("章纲按正文对平：物品/任务偏差回写章纲，不要求改正文", async () => {
  const { reconcilePlanDrift } = await import("../src/core/chapters/settle.ts");
  // 第 5 章：章纲写「钥匙齿形照片 used」「击败伴娘 done」，正文实际是 destroyed / 没提任务
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES ('SC5', ?, 5, '第5章', '照片烧成了灰，他把灰扫进垃圾桶。' || ?, 400, 'generated', 1, ?, ?)`,
  ).run(P, PAD, t, t);
  saveContract(
    P,
    "chapter",
    5,
    {
      numbersAfter: [],
      itemsAfter: [{ name: "钥匙齿形照片", status: "used" }],
      taskProgress: [{ key: "击败伴娘", status: "done" }],
    },
    [],
    db,
  );

  const drifts = [
    { kind: "contract" as const, message: "物品「钥匙齿形照片」：章纲写 used，正文为 destroyed" },
    { kind: "contract" as const, message: "任务「击败伴娘」：章纲标为已完成，但正文没有出现这个任务" },
    { kind: "rule" as const, message: "数值：积分不能为负" },
  ];
  const r = reconcilePlanDrift(P, 5, drifts, db);
  assert.equal(r.fixed, 2, JSON.stringify(r));
  assert.equal(r.left.length, 1, "数值类偏差必须留给正文修复");
  assert.ok(r.left[0]!.message.includes("积分"));

  const row = db
    .prepare(`SELECT contract_json FROM outline_contract WHERE project_id = ? AND scope = 'chapter' AND ref_idx = 5`)
    .get(P) as { contract_json: string };
  const cc = JSON.parse(row.contract_json) as {
    itemsAfter: { name: string; status: string }[];
    taskProgress: { key: string; status: string }[];
  };
  assert.equal(cc.itemsAfter.find((i) => i.name === "钥匙齿形照片")!.status, "destroyed");
  assert.equal(cc.taskProgress.find((tt) => tt.key === "击败伴娘")!.status, "open");

  // 正文一个字没动
  const ch = db.prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = 5`).get(P) as {
    content: string;
  };
  assert.ok(ch.content.startsWith("照片烧成了灰"));
});
