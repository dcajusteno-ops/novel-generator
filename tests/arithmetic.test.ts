import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-arith-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { verifyArithmetic } = await import("../src/core/continuity/arithmetic.ts");

const db = openDb();
migrate(db);
const now = Date.now();
const P = "PA";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '算术测试', 'writing', 'body', 10, 1500, ?, ?)`,
).run(P, now, now);

let seq = 0;
function chapter(idx: number, content: string) {
  seq += 1;
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 500, 'generated', 1, ?, ?)`,
  ).run(`A${seq}`, P, idx, `第${idx}章`, content, now, now);
}

chapter(1, "结算完成。当前积分：1000。");
chapter(2, "任务奖励 500 积分。当前积分：1200。");
chapter(3, "消耗 200 积分。当前积分：1000。");

test("余额 + 收支 ≠ 新余额时报数值算术错误", () => {
  const issues = verifyArithmetic(P, db);
  const a = issues.find((i) => i.chapters.includes(2));
  assert.ok(a, "第 2 章应报错");
  assert.equal(a!.type, "数值算术");
  assert.equal(a!.severity, "error");
  assert.match(a!.description, /1,000/);
  assert.match(a!.description, /1,500/);
});

test("接得上的收支链不报", () => {
  const issues = verifyArithmetic(P, db, { from: 2, to: 3 });
  // 第 3 章：上章正文余额 1200，消耗 200 应得 1000，正好一致
  assert.equal(issues.filter((i) => i.chapters.includes(3)).length, 0);
});

test("过渡句起值接不上上一章也报", () => {
  chapter(4, "余额：900 → 1000。");
  const issues = verifyArithmetic(P, db, { from: 3, to: 4 });
  const a = issues.find((i) => i.chapters.includes(4));
  assert.ok(a);
  assert.match(a!.description, /900/);
});

test("同章既有过渡句又有不符的余额句时报出来", () => {
  const R = "PA3";
  db.prepare(
    `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, '过渡与余额冲突', 'writing', 'body', 10, 1500, ?, ?)`,
  ).run(R, now, now);
  const rows: [number, string][] = [
    [1, "当前积分：100。"],
    [2, "系统结算，余额：100 → 50。面板显示，当前积分：30。"],
  ];
  let k = 0;
  for (const [i, text] of rows) {
    k += 1;
    db.prepare(
      `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 500, 'generated', 1, ?, ?)`,
    ).run(`R${k}`, R, i, `第${i}章`, text, now, now);
  }
  const issues = verifyArithmetic(R, db, { from: 1, to: 2 });
  const a = issues.find((i) => /同一章/.test(i.description));
  assert.ok(a, JSON.stringify(issues));
  assert.match(a!.description, /50/);
  assert.match(a!.description, /30/);
});

test("收支与余额自洽的链不报", () => {
  const Q = "PA2";
  db.prepare(
    `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, '算术自洽', 'writing', 'body', 10, 1500, ?, ?)`,
  ).run(Q, now, now);
  const rows: [number, string][] = [
    [1, "当前积分：500。"],
    [2, "奖励 300 积分。当前积分：800。"],
    [3, "消耗 100 积分。当前积分：700。"],
  ];
  let k = 0;
  for (const [i, text] of rows) {
    k += 1;
    db.prepare(
      `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 500, 'generated', 1, ?, ?)`,
    ).run(`Q${k}`, Q, i, `第${i}章`, text, now, now);
  }
  const issues = verifyArithmetic(Q, db, { from: 1, to: 3 });
  assert.equal(issues.length, 0);
});
