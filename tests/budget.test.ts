import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-budget-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { clampChapterWords, resolveChapterBudget } = await import("../src/core/chapters/budget.ts");

const db = openDb();
migrate(db);
const now = Date.now();
const P = "PB";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '预算测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, now, now);

test("字数下限与上限被夹到安全区间", () => {
  assert.equal(clampChapterWords(100), 600);
  assert.equal(clampChapterWords(12000), 8000);
  assert.equal(clampChapterWords(1500), 1500);
});

test("没有章纲时用项目目标，预算区间围绕目标展开", () => {
  const b = resolveChapterBudget(P, 1, db);
  assert.equal(b.target, 2000);
  assert.equal(b.softMin, 1800);
  assert.equal(b.softMax, 2300);
  assert.equal(b.hardMax, 2700);
});

test("章纲 word_budget 优先于项目目标", () => {
  db.prepare(
    `INSERT INTO outline_chapter (id, project_id, chapter_idx, goal, word_budget, created_at, updated_at)
     VALUES ('OB1', ?, 1, '目标', 1500, ?, ?)`,
  ).run(P, now, now);
  const b = resolveChapterBudget(P, 1, db);
  assert.equal(b.target, 1500);
  assert.equal(b.softMax, 1725);
  assert.equal(b.hardMax, 2025); // max(1.35*1500, 1500+300)
});

test("章纲预算只作用于该章，其他章仍用项目目标", () => {
  const b = resolveChapterBudget(P, 2, db);
  assert.equal(b.target, 2000);
  assert.ok(b.hardMax > b.softMax);
});
