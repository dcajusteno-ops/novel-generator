import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-vbatch-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { planVolumeBatch, volumeBatchPreview, volumeIndexes, volumesWithOutline } = await import(
  "../src/core/outline/volumeBatch.ts"
);

const db = openDb(dbFile);
migrate(db, { quiet: true });

test.after(() => {
  db.close();
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${s}`, { force: true });
});

const now = Date.now();

function seed(projectId: string, volumes: number[], withOutline: number[]) {
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, ?, '男频', '玄幻', '', 'writing', 'spine', ?, 2200, ?, ?)`,
  ).run(projectId, `书 ${projectId}`, volumes.length * 15, now, now);
  volumes.forEach((idx, i) => {
    db.prepare(
      `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '往前推', ?, ?)`,
    ).run(`${projectId}V${idx}`, projectId, idx, `第${idx}卷`, i * 15 + 1, (i + 1) * 15, now, now);
  });
  for (const idx of withOutline) {
    db.prepare(
      `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, created_at, updated_at)
       VALUES (?, ?, '目标', '冲突', '[]', '高潮', ?, ?)`,
    ).run(projectId, idx, now, now);
  }
}

seed("VB1", [1, 2, 3, 4, 5], [1, 2]);

test("默认只补没有卷纲的卷，按卷号升序", () => {
  assert.deepEqual(volumeIndexes("VB1", db), [1, 2, 3, 4, 5]);
  assert.deepEqual([...volumesWithOutline("VB1", db)].sort(), [1, 2]);
  assert.deepEqual(planVolumeBatch("VB1", {}, db), [3, 4, 5]);
});

test("force 会把已有卷纲的卷也算进来", () => {
  assert.deepEqual(planVolumeBatch("VB1", { force: true }, db), [1, 2, 3, 4, 5]);
});

test("from/to 范围与 count 上限只影响本次这一批", () => {
  assert.deepEqual(planVolumeBatch("VB1", { from: 2, to: 4 }, db), [3, 4]);
  assert.deepEqual(planVolumeBatch("VB1", { count: 1 }, db), [3]);
  assert.deepEqual(planVolumeBatch("VB1", { count: 2, from: 4 }, db), [4, 5]);
  assert.deepEqual(planVolumeBatch("VB1", { to: 2 }, db), []);
});

test("预览给出总卷数、已有卷纲数、缺失卷与下一卷", () => {
  const p = volumeBatchPreview("VB1", db);
  assert.equal(p.versions, 5);
  assert.equal(p.done, 2);
  assert.deepEqual(p.missing, [3, 4, 5]);
  assert.equal(p.next, 3);
});
