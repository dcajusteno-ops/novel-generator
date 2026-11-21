import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-versions-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { pruneChapterVersions } = await import("../src/core/chapters/versions.ts");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PV";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '版本清理测试', 'writing', 'body', 3, 2000, ?, ?)`,
).run(P, t, t);
db.prepare(
  `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
   VALUES ('VC1', ?, 1, '第一章', '正文', 600, 'generated', 50, ?, ?)`,
).run(P, t, t);

for (let v = 1; v <= 50; v++) {
  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, 'VC1', ?, ?, 600, 'repair', NULL, ?)`,
  ).run(`VV${v}`, v, `内容${v}`, t + v);
}

test("保留最近 40 个版本，删最旧的", () => {
  const removed = pruneChapterVersions(P, 1, db, 40);
  assert.equal(removed, 10);
  const rows = db.prepare(`SELECT version FROM chapter_version WHERE chapter_id = 'VC1' ORDER BY version`).all() as unknown as {
    version: number;
  }[];
  assert.equal(rows.length, 40);
  assert.equal(rows[0]!.version, 11);
  assert.equal(rows[rows.length - 1]!.version, 50);
});

test("不足上限时不动", () => {
  assert.equal(pruneChapterVersions(P, 1, db, 40), 0);
});

test.after(() => {
  try {
    fs.rmSync(dbFile, { force: true });
  } catch {
    /* ignore */
  }
});
