import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-arith-settle-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { planArithmeticRepair, applyArithmeticRepair } = await import("../src/core/continuity/settleArithmetic.ts");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PA";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '算术对平测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, t, t);

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(20);
const contents: Record<number, string> = {
  1: "他打开面板，当前总积分：1000。他收起面板继续赶路。" + PAD,
  2: "系统扣掉两百，余额：1000 → 800。面板又闪了一下，当前积分：900。他皱眉。" + PAD,
  3: "他清点战利品，当前总积分：800。他准备进城。" + PAD,
  4: "他再次打开面板，当前总积分：700。" + PAD,
};
for (const [idx, content] of Object.entries(contents)) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 900, 'generated', 1, ?, ?)`,
  ).run(`PC${idx}`, P, Number(idx), `第${idx}章`, content, t, t);
}

test("有 transition 时，把与「上章末 + 收支」不符的余额句改成期望值", () => {
  const edits = planArithmeticRepair(P, 2, db);
  const hit = edits.find((e) => e.chapter === 2 && e.from === 900);
  assert.ok(hit, JSON.stringify(edits));
  assert.equal(hit!.to, 800);
  assert.match(hit!.replace, /800/);
  assert.ok(!/900/.test(hit!.replace));
});

test("没有 transition 的章不做算术推断", () => {
  const edits = planArithmeticRepair(P, 4, db);
  assert.equal(edits.length, 0, JSON.stringify(edits));
});

test("applyArithmeticRepair 写正文、版本与 needs_review", () => {
  const res = applyArithmeticRepair(P, 2, db);
  assert.ok(res.result, "应有补丁结果");
  assert.ok(res.result!.applied.length >= 1, JSON.stringify(res.result));
  const row = db
    .prepare("SELECT content, status, current_version FROM chapter WHERE project_id = ? AND chapter_idx = 2")
    .get(P) as { content: string; status: string; current_version: number };
  assert.match(row.content, /当前积分：800/);
  assert.ok(!/当前积分：900/.test(row.content));
  assert.equal(row.status, "needs_review");
  assert.ok(row.current_version >= 2);
  const version = db
    .prepare(
      `SELECT source, note FROM chapter_version WHERE chapter_id = ? ORDER BY version DESC LIMIT 1`,
    )
    .get("PC2") as { source: string; note: string };
  assert.equal(version.source, "repair");
  assert.match(version.note, /结算算术对平/);
});

test("期望余额为负时不改（欠债机制交给作者）", () => {
  const P2 = "PB";
  db.prepare(
    `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, '负数保护', 'writing', 'body', 10, 2000, ?, ?)`,
  ).run(P2, t, t);
  const seed: Record<number, string> = {
    1: "他打开面板，当前总积分：100。" + PAD,
    2: "系统扣掉两百，余额：100 → -100。面板显示，当前积分：0。他愣住。" + PAD,
  };
  for (const [idx, content] of Object.entries(seed)) {
    db.prepare(
      `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 400, 'generated', 1, ?, ?)`,
    ).run(`PD${idx}`, P2, Number(idx), `第${idx}章`, content, t, t);
  }
  const edits = planArithmeticRepair(P2, 2, db);
  assert.equal(edits.length, 0, JSON.stringify(edits));
});
