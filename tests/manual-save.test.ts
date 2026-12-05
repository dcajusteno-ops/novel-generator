import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-manual-save-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { applyManualContent, validateManualContent, ManualSaveError } = await import(
  "../src/core/chapters/manual-save.ts"
);

const db = openDb();
migrate(db);
const P = "PMANUAL";
const t = Date.now();
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '手改测试', 'writing', 'body', 100, 2000, ?, ?)`,
).run(P, t, t);

db.prepare(
  `INSERT INTO outline_chapter (id, project_id, chapter_idx, goal, word_budget, created_at, updated_at)
   VALUES ('OC1', ?, 1, '第一章目标', 2000, ?, ?)`,
).run(P, t, t);
db.prepare(
  `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
   VALUES ('CH1', ?, 1, '第一章', ?, 500, 'generated', 1, ?, ?)`,
).run(P, "他".repeat(500), t, t);

test("不足 200 字的正文直接拒绝", () => {
  assert.throws(
    () => validateManualContent("太短了", 0),
    (e: unknown) => e instanceof ManualSaveError && e.status === 422 && /不足 200 字/.test((e as Error).message),
  );
});

test("原章超过 400 字时删减到 40% 以下拒绝", () => {
  assert.throws(
    () => validateManualContent("他".repeat(300), 1000),
    (e: unknown) => e instanceof ManualSaveError && /幅度过大/.test((e as Error).message),
  );
});

test("手改保存：版本 +1、状态 needs_review、章纲 needs_resync、新增 manual 版本", async () => {
  const text = "他".repeat(300) + "\n\n" + "她".repeat(200);
  const r = await applyManualContent({
    projectId: P,
    chapterIdx: 1,
    content: text,
    db,
    checkContinuity: true,
    refreshDerived: false,
  });
  assert.equal(r.version, 2);
  assert.equal(r.wordCount, 500);
  assert.equal(r.created, false);

  const ch = db.prepare(`SELECT content, word_count, status, current_version FROM chapter WHERE id = 'CH1'`).get() as {
    content: string;
    word_count: number;
    status: string;
    current_version: number;
  };
  assert.equal(ch.current_version, 2);
  assert.equal(ch.status, "needs_review");
  assert.equal(ch.word_count, 500);
  assert.equal(ch.content, text.trim());

  const ver = db
    .prepare(`SELECT version, source, note FROM chapter_version WHERE chapter_id = 'CH1' ORDER BY version DESC LIMIT 1`)
    .get() as { version: number; source: string; note: string };
  assert.equal(ver.version, 2);
  assert.equal(ver.source, "manual");

  const oc = db.prepare(`SELECT status FROM outline_chapter WHERE project_id = ? AND chapter_idx = 1`).get(P) as {
    status: string;
  };
  assert.equal(oc.status, "needs_resync");
});

test("没有正文的章节可以直接手写，自动建行", async () => {
  const text = "风".repeat(260);
  const r = await applyManualContent({ projectId: P, chapterIdx: 2, content: text, db, refreshDerived: false });
  assert.equal(r.created, true);
  assert.equal(r.version, 1);
  const ch = db
    .prepare(`SELECT content, word_count, source FROM chapter WHERE project_id = ? AND chapter_idx = 2`)
    .get(P) as { content: string; word_count: number; source: string };
  assert.equal(ch.word_count, 260);
  assert.equal(ch.source, "manual");
});
