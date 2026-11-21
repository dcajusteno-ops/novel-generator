import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-audit-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { groundAuditIssues, issueId, diffAuditIssues, dedupeAuditIssues, saveAuditReport, getAuditReport, comparableReport } =
  await import("../src/core/audit/audit.ts");

const db = openDb();
migrate(db);
const now = Date.now();
const P = "PA";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '审计测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, now, now);
db.prepare(
  `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
   VALUES ('A1', ?, 1, '第一章', ?, 40, 'generated', 1, ?, ?),
          ('A2', ?, 2, '第二章', ?, 40, 'generated', 1, ?, ?)`,
).run(
  P,
  "玉佩在他手里。积分还剩一百。他把玉佩收进怀里。",
  now,
  now,
  P,
  "她走进城门。街上没有人。积分还剩八十。",
  now,
  now,
);

function issue(over: Record<string, unknown> = {}) {
  return {
    severity: "error" as const,
    type: "数值矛盾",
    chapters: [1, 2],
    description: "积分前后不一致，第一章一百，第二章八十",
    suggestion: "统一积分口径",
    source: "llm" as const,
    evidence: [
      { chapter: 1, quote: "积分还剩一百" },
      { chapter: 2, quote: "积分还剩八十" },
    ],
    ...over,
  } as never;
}

test("证据部分命中：保留问题并标记 evidencePartial，不再直接丢弃", () => {
  const { issues, unverified } = groundAuditIssues(P, [issue({ evidence: [{ chapter: 1, quote: "积分还剩一百" }, { chapter: 2, quote: "第二章不存在的原文" }] })], db);
  assert.equal(unverified, 0);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].evidence?.length, 1);
  assert.equal(issues[0].evidencePartial, true);
  assert.equal(issues[0].evidenceComplete, false);
  assert.ok(issues[0].id);
});

test("证据全部对不上：计入 unverified 并丢弃", () => {
  const { issues, unverified } = groundAuditIssues(P, [issue({ evidence: [{ chapter: 1, quote: "这句话根本不存在啊" }] })], db);
  assert.equal(unverified, 1);
  assert.equal(issues.length, 0);
});

test("issueId 只由类型/章节/证据决定，描述改写不换 id", () => {
  const a = issue({ evidence: [{ chapter: 2, quote: "积分还剩八十" }, { chapter: 1, quote: "积分还剩一百" }] });
  const b = issue({ description: "换成完全不同的描述文字", suggestion: "也不同" });
  assert.equal(issueId(a), issueId(b));
});

test("diff 优先按 id 配对：描述变了仍算 retained", () => {
  const prev = [issue({ id: "stable-id-1" })];
  const next = [issue({ id: "stable-id-1", description: "描述已改写，但仍是同一处矛盾" })];
  const d = diffAuditIssues(prev, next);
  assert.equal(d.retained, 1);
  assert.equal(d.resolvedCount, 0);
  assert.equal(d.addedCount, 0);
});

test("dedupe 合并同一组数字的不同措辞（同类型、章节相交）", () => {
  const a = issue({ description: "第一张积分 100，第二章变成 80，中间没有收支。", id: undefined });
  const b = issue({ description: "数值对不上：100 到 80 的差额没有交代。", id: undefined });
  const out = dedupeAuditIssues([a, b] as never);
  assert.equal(out.length, 1);
});

test("saveAuditReport 写入 counts（沿续/新检出/已消失）", () => {
  const report = {
    createdAt: Date.now(),
    range: { from: 1, to: 2 },
    stats: { chapters: 2, words: 80, outlines: 2, summaries: 2 },
    summary: { errors: 1, warnings: 0, infos: 0 },
    issues: [issue({ id: "x1" })] as never,
    diff: { resolvedCount: 2, addedCount: 1, retained: 1, resolved: [], added: [] },
  } as never;
  saveAuditReport(P, report as never, db);
  const back = getAuditReport(P, db) as { counts?: { total: number; carried: number; newFound: number; resolved: number } };
  assert.deepEqual(back.counts, { total: 1, carried: 1, newFound: 1, resolved: 2 });
});

test("跨模式不可比：完整报告与规则报告不做 diff", () => {
  const full = { mode: undefined, issues: [] } as never;
  const facts = { mode: "facts", issues: [] } as never;
  assert.equal(comparableReport(full, "facts"), null);
  assert.equal(comparableReport(facts, "full"), null);
  assert.equal(comparableReport(facts, "facts"), facts);
  assert.equal(comparableReport(full, "full"), full);
});

test.after(() => {
  db.close();
  try {
    fs.unlinkSync(dbFile);
  } catch {
    /* ignore */
  }
});
