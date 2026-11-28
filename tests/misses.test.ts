import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-misses-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { collectChapterMisses, renderMisses } = await import("../src/core/chapters/misses.ts");

const db = openDb(dbFile);
migrate(db, { quiet: true });

test.after(() => {
  db.close();
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${s}`, { force: true });
});

const now = Date.now();
const P = "MISS1";

const LONG = "x";
const para = (s: string) => `${s}${LONG.repeat(0)}`;

function seed(content: string, mustHit: string[]): void {
  db.prepare(`DELETE FROM chapter WHERE project_id = ?`).run(P);
  db.prepare(`DELETE FROM outline_chapter WHERE project_id = ?`).run(P);
  db.prepare(`DELETE FROM chapter_settle WHERE project_id = ?`).run(P);
  db.prepare(
    `INSERT OR REPLACE INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, '缺口书', '女频', '快穿', '', 'writing', 'spine', 30, 2200, ?, ?)`,
  ).run(P, now, now);
  db.prepare(
    `INSERT INTO outline_chapter (id, project_id, chapter_idx, volume_idx, source, status, goal, must_hit_json, word_budget, created_at, updated_at)
     VALUES (?, ?, 1, 1, 'planned', 'planned', '拿钥匙', ?, 2200, ?, ?)`,
  ).run(`${P}-oc`, P, JSON.stringify(mustHit), now, now);
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
     VALUES (?, ?, 1, '第1章', ?, ?, 'generated', 'gen', 1, ?, ?)`,
  ).run(`${P}-ch`, P, content, content.replace(/\s/g, "").length, now, now);
}

test("首次生成（没有上一版）不产出任何要求", () => {
  db.prepare(`DELETE FROM chapter WHERE project_id = ?`).run(P);
  const misses = collectChapterMisses(P, 1, db);
  assert.equal(misses.length, 0);
  assert.equal(renderMisses(misses), "");
});

test("章纲必达点没落地 → 带进要求", () => {
  seed("她把门推开，屋里没有人。她站了一会儿，转身走了。".repeat(24), ["必须拿到铜钥匙"]);
  const misses = collectChapterMisses(P, 1, db);
  assert.ok(misses.some((m) => m.source === "章纲必达点" && m.text.includes("铜钥匙")));
  const text = renderMisses(misses);
  assert.ok(text.includes("上一版被质检标记的缺口"));
  assert.ok(text.includes("章纲必达点"));
});

test("必达点已经在正文里出现过 → 不再要求", () => {
  seed("她把铜钥匙插进锁孔，拧了一下，门开了。接下来是一段很长的叙述。".repeat(24), ["必须拿到铜钥匙"]);
  const misses = collectChapterMisses(P, 1, db);
  assert.ok(!misses.some((m) => m.source === "章纲必达点"));
});

test("门禁失败项（复读）→ 用当前正文重算并带进要求", () => {
  // 三段逐字相同的长段：复读门禁必须报 error（>300 字才算「有上一版」）
  const dup =
    "她把手机塞进口袋，屏幕还亮着，照亮了半张脸。她停下来，回头看了一眼那扇关上的门，又看了看二楼窗户里晃动的影子，最后把围巾往上拉了拉，遮住半张脸。";
  seed(`${dup}\n\n${dup}\n\n${dup}\n\n${dup}\n\n${dup}`, []);
  const misses = collectChapterMisses(P, 1, db);
  const gate = misses.find((m) => m.source === "质量门禁" && m.text.includes("复读"));
  assert.ok(gate, `期望有复读门禁条目，实际：${JSON.stringify(misses)}`);
  assert.ok(gate.text.includes("要求"));
});

test("章末结算偏差 → 带进要求", () => {
  seed("一段足够长的正文，用来让这一章算作已经有上一版。".repeat(20), []);
  db.prepare(
    `INSERT INTO chapter_settle (id, project_id, chapter_idx, status, drift_json, note, updated_at)
     VALUES (?, ?, 1, 'unresolved', ?, '', ?)`,
  ).run(`${P}-st`, P, JSON.stringify(["积分 500 → 300 没有交代代价"]), now);
  const misses = collectChapterMisses(P, 1, db);
  assert.ok(misses.some((m) => m.source === "章末结算" && m.text.includes("积分")));
});

test("同一件事只留一条（门禁与规则层重复上报去重）", () => {
  seed("她把门推开，屋里没有人。她站了一会儿，转身走了。".repeat(24), ["必须拿到铜钥匙"]);
  const misses = collectChapterMisses(P, 1, db);
  const keys = misses.map((m) => m.text.replace(/[\s\p{P}\p{S}]/gu, "").slice(0, 40));
  assert.equal(new Set(keys).size, keys.length);
});

test("渲染成块时每组最多 8 条，且带自查提示", () => {
  const misses = Array.from({ length: 12 }, (_, i) => ({ source: "质量门禁", text: `第${i}条` }));
  const text = renderMisses(misses);
  assert.equal((text.match(/^- 第/gm) ?? []).length, 8);
  assert.ok(text.includes("写完自查"));
});
