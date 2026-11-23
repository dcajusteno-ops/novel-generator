import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-chfix-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { applyChapterFix } = await import("../src/core/outline/chapterFix.ts");
const { chaptersAlignmentForProject } = await import("../src/core/outline/align.ts");

const db = openDb(dbFile);
migrate(db, { quiet: true });

test.after(() => {
  db.close();
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${s}`, { force: true });
});

const now = Date.now();

function seed() {
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES ('CF1', '一键修复书', '女频', '快穿', '', 'writing', 'spine', 30, 2200, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
     VALUES ('CFV1', 'CF1', 1, '第一卷', 1, 15, '往前推', ?, ?)`,
  ).run(now, now);

  // 第 1 章正文已写（旧开篇方案写的），第 2、3 章只有章纲、没有正文
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
     VALUES ('CFC1', 'CF1', 1, '第1章', '正文', 2408, 'generated', 'gen', 1, ?, ?)`,
  ).run(now, now);

  const chap = (idx: number, goal: string) =>
    db.prepare(
      `INSERT INTO outline_chapter (id, project_id, chapter_idx, goal, conflict, hook_text, scenes_json, foreshadow_ops_json, word_budget, status, source, created_at, updated_at)
       VALUES (?, 'CF1', ?, ?, '有人拦路', '章末断章', '[]', '[]', 2200, 'planned', 'opening', ?, ?)`,
    ).run(`CFOC${idx}`, idx, goal, now, now);
  chap(1, "开篇即冲突");
  chap(2, "第一次小胜");
  chap(3, "明确敌人");

  const fsRow = (key: string, plant: number) =>
    db.prepare(
      `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, created_at, updated_at)
       VALUES (?, 'CF1', ?, ?, ?, NULL, 'small', 'planned', ?, ?)`,
    ).run(`CFF${key}`, key, key, plant, now, now);
  fsRow("债主联盟的存在", 1);
  fsRow("黑色硬壳笔记本", 2);
  fsRow("第二名快穿者介入", 3);
}

seed();

test("一键修复：没写正文的章补进 plant，正文已定的章顺延到后面可写章", () => {
  const before = chaptersAlignmentForProject("CF1", db);
  assert.ok(before.summary.error >= 3, `修之前应当有硬伤，实际 ${before.summary.error}`);

  const res = applyChapterFix("CF1", db);
  assert.equal(res.dropped, 0);
  assert.ok(res.patched >= 2, `第 2、3 章应补进 plant，实际 ${res.patched}`);
  assert.ok(res.replanted >= 1, `第 1 章的伏笔应顺延，实际 ${res.replanted}`);

  // 第 1 章正文已定稿，那条伏笔顺延到下一个没写正文的章（第 2 章）
  const moved = db.prepare(`SELECT plant_chapter, note FROM foreshadow WHERE project_id = 'CF1' AND key = '债主联盟的存在'`).get() as {
    plant_chapter: number;
    note: string | null;
  };
  assert.equal(moved.plant_chapter, 2);
  assert.match(moved.note ?? "", /正文已定稿/);

  // 第 2、3 章的 chapter 行补上了对应的 plant
  for (const [idx, key] of [
    [2, "黑色硬壳笔记本"],
    [3, "第二名快穿者介入"],
  ] as const) {
    const row = db
      .prepare(`SELECT foreshadow_ops_json FROM outline_chapter WHERE project_id = 'CF1' AND chapter_idx = ?`)
      .get(idx) as { foreshadow_ops_json: string };
    assert.ok(row.foreshadow_ops_json.includes(key), `第 ${idx} 章应补进「${key}」`);
  }

  assert.equal(res.alignment.summary.error, 0, "修完不应再有硬伤");
});

test("一键修复是幂等的：再点一次不会重复补、也不会再顺延", () => {
  const again = applyChapterFix("CF1", db);
  assert.equal(again.patched, 0);
  assert.equal(again.replanted, 0);
  assert.equal(again.dropped, 0);
  assert.equal(again.alignment.summary.error, 0);
});
