import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-goal-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { getWritingGoal, saveWritingGoal, normalizeWordsMode } = await import("../src/core/goals/store.ts");

const db = ensureMigrated();
const P = "GOAL";
const t = Date.now();
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '目标测试', 'writing', 'body', 500, 2500, ?, ?)`,
).run(P, t, t);

function writeRaw(projectId: string, json: unknown): void {
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(`writing_goal:${projectId}`, JSON.stringify(json), Date.now());
}

test("老数据没有 wordsMode 时按 soft 处理（写满章节优先）", () => {
  writeRaw(P, { untilChapter: 420, targetWords: 1_000_000, updatedAt: Date.now() });
  const goal = getWritingGoal(P, db);
  assert.equal(goal?.wordsMode, "soft");
  assert.equal(goal?.targetWords, 1_000_000);
});

test("保存 cap 后读回来仍是 cap", () => {
  saveWritingGoal(P, { untilChapter: 420, targetWords: 1_000_000, wordsMode: "cap" }, db);
  assert.equal(getWritingGoal(P, db)?.wordsMode, "cap");
});

test("只改字数目标时保留已存的 wordsMode", () => {
  saveWritingGoal(P, { untilChapter: 420, targetWords: 1_000_000, wordsMode: "cap" }, db);
  saveWritingGoal(P, { targetWords: 900_000 }, db);
  const goal = getWritingGoal(P, db);
  assert.equal(goal?.wordsMode, "cap");
  assert.equal(goal?.targetWords, 900_000);
});

test("显式传 soft 可以把 cap 改回来", () => {
  saveWritingGoal(P, { untilChapter: 420, targetWords: 1_000_000, wordsMode: "cap" }, db);
  saveWritingGoal(P, { untilChapter: 420, targetWords: 1_000_000, wordsMode: "soft" }, db);
  assert.equal(getWritingGoal(P, db)?.wordsMode, "soft");
});

test("正常化只认 cap，其它值一律 soft", () => {
  assert.equal(normalizeWordsMode("cap"), "cap");
  assert.equal(normalizeWordsMode("soft"), "soft");
  assert.equal(normalizeWordsMode(undefined), "soft");
  assert.equal(normalizeWordsMode("CAP"), "soft");
  assert.equal(normalizeWordsMode(1), "soft");
});

test("直到章数非法时返回 null", () => {
  writeRaw("GOAL_BAD", { untilChapter: 0, targetWords: 100, updatedAt: Date.now() });
  assert.equal(getWritingGoal("GOAL_BAD", db), null);
});
