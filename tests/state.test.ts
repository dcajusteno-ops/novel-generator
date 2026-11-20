import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";

const dbFile = path.join(os.tmpdir(), `novel-state-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { getStateBefore, renderStateBlock } = await import("../src/core/state/state.ts");

const db = openDb();
migrate(db);
const now = Date.now();
const P = "PS";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '状态测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, now, now);

const contents: Record<number, string> = {
  1: "第一章正文：他在山门领取玉佩。积分还剩一百。",
  2: "第二章正文：玉佩已经遗失。积分还剩八十。意识清醒度四十。",
  3: "第三章正文：这一段正文被改过，状态卡应视为过期。",
  4: "第四章正文：准备出发。",
};
for (const [idx, content] of Object.entries(contents)) {
  const id = `S${idx}`;
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 400, 'generated', 1, ?, ?)`,
  ).run(id, P, Number(idx), `第${idx}章`, content, now, now);
}

function sha1(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}

function seedState(idx: number, state: unknown, hash = sha1(contents[idx])) {
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET state_json = excluded.state_json, text_hash = excluded.text_hash`,
  ).run(`S${idx}`, P, idx, JSON.stringify(state), hash, now);
}

seedState(1, {
  numbers: [{ metric: "积分", value: 100, quote: "积分还剩一百" }],
  items: [{ name: "玉佩", status: "held", holder: "他", quote: "领取玉佩" }],
  rank: "外门",
  location: "山门",
  timeLeft: [{ what: "大比", at: "三天" }],
  threads: ["玉佩的来历"],
  facts: [],
});
seedState(2, {
  numbers: [
    { metric: "积分", value: 80, quote: "积分还剩八十" },
    { metric: "意识清醒度", value: 40, quote: "意识清醒度四十" },
  ],
  items: [{ name: "玉佩", status: "lost", quote: "玉佩已经遗失" }],
  timeLeft: [{ what: "大比", at: "两天" }],
  threads: [],
  facts: [],
});
// 第三章的 hash 与当前正文不一致：过期卡应被跳过
seedState(3, {
  numbers: [{ metric: "积分", value: 9999, quote: "过期数据" }],
  items: [],
  timeLeft: [],
  threads: [],
  facts: [],
}, "stale-hash");

test("合并状态：逐指标取最近值，物品按章序合并，过期卡跳过", () => {
  const s = getStateBefore(P, 4, db);
  assert.ok(s);
  assert.equal(s.throughChapter, 2);
  const points = s.numbers.find((n) => n.metric === "积分");
  assert.equal(points?.value, 80);
  assert.equal(points?.chapter, 2);
  assert.equal(s.numbers.find((n) => n.metric === "意识清醒度")?.value, 40);
  assert.equal(s.numbers.some((n) => n.value === 9999), false);
  const jade = s.items.find((i) => i.name === "玉佩");
  assert.equal(jade?.status, "lost");
  assert.equal(s.rank, "外门");
  assert.equal(s.location, "山门");
  assert.equal(s.timeLeft[0]?.at, "两天");
  assert.equal(s.threads[0], "玉佩的来历");
});

test("渲染状态块：含权威声明、数值与已变动，硬限 800 字", () => {
  const block = renderStateBlock(P, 4, db);
  assert.ok(block.startsWith("（以第 2 章末为准）"));
  assert.ok(block.includes("数值："));
  assert.ok(block.includes("已变动：玉佩（遗失）"));
  assert.ok(block.includes("限时：大比 两天"));
  assert.ok(block.length <= 800);
});

test("超长悬念会被截断到 800 字以内", () => {
  seedState(2, {
    numbers: [{ metric: "积分", value: 80, quote: "积分还剩八十" }],
    items: [{ name: "玉佩", status: "lost", quote: "玉佩已经遗失" }],
    timeLeft: [{ what: "大比", at: "两天" }],
    threads: Array.from({ length: 30 }, (_, i) => `悬念${i}：${"很长的线索描述".repeat(6)}`),
    facts: [],
  });
  const block = renderStateBlock(P, 4, db);
  assert.ok(block.length <= 800, `block length = ${block.length}`);
});

test("没有状态卡时返回 null / 空串", () => {
  assert.equal(getStateBefore(P, 1, db), null);
  assert.equal(renderStateBlock(P, 1, db), "");
});

test.after(() => {
  db.close();
  try {
    fs.unlinkSync(dbFile);
  } catch {
    /* ignore */
  }
});
