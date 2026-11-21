import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-time-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { parseTimeSkips, auditTimeSkips } = await import("../src/core/continuity/timeAudit.ts");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PT";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '时间线测试', 'writing', 'body', 5, 2000, ?, ?)`,
).run(P, t, t);

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(14);
const chapters: Record<number, string> = {
  1: "面板亮起，倒计时：02:00:00。他转身走进大楼。" + PAD,
  2: "倒计时：01:00:00。次日，他回到公司，桌上多了一封信。" + PAD,
  3: "倒计时：00:30:00。半个时辰后，他赶到仓库。" + PAD,
};
for (const [idx, content] of Object.entries(chapters)) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 600, 'generated', 1, ?, ?)`,
  ).run(`TC${idx}`, P, Number(idx), `第${idx}章`, content, t, t);
}

test("解析时间说法", () => {
  const skips = parseTimeSkips("次日，三日后，半个时辰后，一炷香。");
  assert.ok(skips.some((s) => s.phrase === "次日" && s.seconds === 86400));
  assert.ok(skips.some((s) => s.phrase === "三日后" && s.seconds === 3 * 86400));
  assert.ok(skips.some((s) => s.phrase.includes("半个时辰") && s.seconds === 3600));
});

test("次日 vs 一小时倒计时：报 warn", () => {
  const issues = auditTimeSkips(P, db, { from: 1, to: 5 });
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.chapters[0], 2);
  assert.equal(issues[0]!.severity, "warn");
  assert.match(issues[0]!.description, /次日/);
});

test("半个时辰 vs 半小时倒计时：在容差内，不报", () => {
  const ch3 = auditTimeSkips(P, db, { from: 3, to: 3 });
  assert.deepEqual(ch3, []);
});

test.after(() => {
  try {
    fs.rmSync(dbFile, { force: true });
  } catch {
    /* ignore */
  }
});
