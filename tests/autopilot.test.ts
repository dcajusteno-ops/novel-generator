import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-autopilot-words-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { wordGoalAction } = await import("../src/core/chapters/autopilot.ts");

const TARGET = 1_000_000;

test("cap 模式：到数就停，哪怕只多一个字", () => {
  assert.equal(wordGoalAction("cap", TARGET, TARGET - 1, false), "none");
  assert.equal(wordGoalAction("cap", TARGET, TARGET, false), "stop");
  assert.equal(wordGoalAction("cap", TARGET, TARGET + 50_000, false), "stop");
});

test("soft 模式：到数只提示一次，之后继续写", () => {
  assert.equal(wordGoalAction("soft", TARGET, TARGET - 1, false), "none");
  assert.equal(wordGoalAction("soft", TARGET, TARGET, false), "notify");
  assert.equal(wordGoalAction("soft", TARGET, TARGET, true), "none");
  assert.equal(wordGoalAction("soft", TARGET, TARGET + 80_000, true), "none");
});

test("没有字数目标时永远不停", () => {
  for (const mode of ["soft", "cap"] as const) {
    assert.equal(wordGoalAction(mode, 0, 5_000_000, false), "none");
    assert.equal(wordGoalAction(mode, 0, 5_000_000, true), "none");
  }
});
