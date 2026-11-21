import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";

const dbFile = path.join(os.tmpdir(), `novel-continuity-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { verifyContinuity, mergeRuleIssues } = await import("../src/core/continuity/verify.ts");
const { lockFact, applyLockedFacts, getAdjudicated, markAdjudicated } = await import("../src/core/continuity/facts.ts");
const { issueId } = await import("../src/core/audit/audit.ts");
type AuditIssue = import("../src/core/audit/audit.ts").AuditIssue;

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PC";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '连续性测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, t, t);

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(20);
const contents: Record<number, string> = {
  1: "他打开面板，当前总积分：1200。玉佩还在他手里，阶位是外门弟子。" + PAD,
  2: "面板上的数字变成了当前总积分：-300。玉佩已经碎了，阶位变成内门弟子。" + PAD,
  3: "倒计时：01:00。他低头看面板，当前总积分：1200。过了一会儿，当前总积分：900。玉佩还在他手里。" + PAD,
  4: "倒计时：00:30。他继续赶路。" + PAD,
  5: "倒计时：02:00。他停下脚步。" + PAD,
};
for (const [idx, content] of Object.entries(contents)) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 600, 'generated', 1, ?, ?)`,
  ).run(`C${idx}`, P, Number(idx), `第${idx}章`, content, t, t);
}

function sha1(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}

function seedState(idx: number, state: unknown) {
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET state_json = excluded.state_json, text_hash = excluded.text_hash`,
  ).run(`C${idx}`, P, idx, JSON.stringify(state), sha1(contents[idx]!), t);
}

seedState(1, {
  numbers: [{ metric: "积分", value: 1200, quote: "当前总积分：1200" }],
  items: [{ name: "玉佩", status: "held", quote: "玉佩还在他手里" }],
  rank: "外门弟子",
  threads: [],
  facts: [],
});
seedState(2, {
  numbers: [{ metric: "积分", value: -300, quote: "当前总积分：-300" }],
  items: [{ name: "玉佩", status: "destroyed", quote: "玉佩已经碎了" }],
  rank: "内门弟子",
  threads: [],
  facts: [],
});
seedState(3, {
  numbers: [{ metric: "积分", value: 900, quote: "当前总积分：900" }],
  items: [{ name: "玉佩", status: "held", quote: "玉佩还在他手里" }],
  rank: "内门弟子",
  threads: [],
  facts: [],
});

test("规则层：负数、同章两个余额、倒计时倒走、物品毁后复得、阶位跳变都能报出", () => {
  const issues = verifyContinuity(P, db);
  const text = issues.map((i) => `${i.type}:${i.description}`).join("\n");
  assert.ok(issues.length >= 4, text);
  assert.ok(issues.some((i) => /负数/.test(i.description)), "negative balance");
  assert.ok(issues.some((i) => /同一章内 积分/.test(i.description)), "same-chapter mismatch");
  assert.ok(issues.some((i) => /倒计时从第 4 章.*增加到第 5 章/.test(i.description)), "countdown increase");
  assert.ok(issues.some((i) => /玉佩/.test(i.description) && /碎|毁|失去/.test(i.description)), "item reuse");
  assert.ok(issues.some((i) => /阶位/.test(i.description)), "rank jump");
  // 规则问题都带稳定 id 与证据（事实对账的问题 id 以 fact- 开头）
  for (const i of issues) {
    assert.ok(i.id?.startsWith("rule-") || i.id?.startsWith("fact-"));
    assert.ok((i.evidence?.length ?? 0) > 0);
  }
});

test("事实键：描述换措辞、证据换顺序，id 不变", () => {
  const a: AuditIssue = {
    severity: "error",
    type: "数值",
    chapters: [1, 2],
    description: "第1章积分是 1200，第2章变成 -300，互相矛盾",
    source: "llm",
    evidence: [
      { chapter: 1, quote: "当前总积分：1200" },
      { chapter: 2, quote: "当前总积分：-300" },
    ],
  };
  const b: AuditIssue = {
    ...a,
    description: "两章积分对不上（1200 与 -300）",
    evidence: [
      { chapter: 2, quote: "当前总积分：-300" },
      { chapter: 1, quote: "当前总积分：1200" },
    ],
  };
  assert.equal(issueId(a), issueId(b));
  const c: AuditIssue = { ...a, chapters: [1, 3] };
  assert.notEqual(issueId(a), issueId(c));
});

test("锁定事实：数值写回正文，裁决名单可增删", () => {
  lockFact(P, { kind: "number", key: "积分", chapterIdx: 1, value: 500, note: "测试裁决" }, db);
  const applied = applyLockedFacts(P, db);
  assert.ok(applied.applied >= 1, JSON.stringify(applied));
  const row = db.prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = 1`).get(P) as {
    content: string;
  };
  assert.ok(row.content.includes("当前总积分：500"), row.content.slice(0, 60));
  assert.ok(!row.content.includes("当前总积分：1200"));

  markAdjudicated(P, "abc123", db);
  assert.ok(getAdjudicated(P, db).includes("abc123"));
});

test("合并规则问题：已存在的同类型同章节不重复加，summary 重算", () => {
  const report = {
    issues: [
      { severity: "error", type: "物品", chapters: [2], description: "已有", source: "llm", evidence: [{ chapter: 2, quote: "x" }] },
    ] as AuditIssue[],
    summary: { errors: 1, warnings: 0, infos: 0 },
  };
  const rules = verifyContinuity(P, db);
  const merged = mergeRuleIssues(report, rules);
  assert.ok(merged.issues.length >= 1);
  assert.equal(merged.summary.errors, merged.issues.filter((i) => i.severity === "error").length);
  assert.equal(merged.issues.filter((i) => i.type === "物品" && i.chapters.join(",") === "2").length, 1);
});

test.after(() => {
  db.close();
  try {
    fs.unlinkSync(dbFile);
  } catch {
    /* ignore */
  }
});
