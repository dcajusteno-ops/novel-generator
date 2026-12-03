import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-kbauto-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const kb = await import("../src/core/knowledge/knowledge.ts");
const auto = await import("../src/core/knowledge/auto.ts");

const db = openDb();
migrate(db);
const t = Date.now();

function newProject(id: string): void {
  db.prepare(
    `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, ?, 'writing', 'body', 20, 2000, ?, ?)`,
  ).run(id, `自动维护测试书 ${id}`, t, t);
}

function addCharacter(id: string, projectId: string, name: string, createdAt: number): void {
  db.prepare(
    `INSERT INTO character (id, project_id, role, name, profile_json, state_json, source,
       first_appear_chapter, created_at, updated_at)
     VALUES (?, ?, 'protagonist', ?, '{"identity":"剑客"}', '{}', 'overview', 1, ?, ?)`,
  ).run(id, projectId, name, createdAt, createdAt);
}

function addChapter(projectId: string, idx: number): void {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1200, 'generated', 1, ?, ?)`,
  ).run(`CH-${projectId}-${idx}`, projectId, idx, `第${idx}章`, "风雪扑面，他继续赶路。".repeat(60), t, t);
}

newProject("KA1");
addCharacter("KAC1", "KA1", "沈无咎", t);

test("默认开启自动维护，抽取间隔默认 10 章", () => {
  const s = auto.getKbAutoSettings("KA1", db);
  assert.equal(s.enabled, true);
  assert.equal(s.sync, true);
  assert.equal(s.extract, true);
  assert.equal(s.everyChapters, 10);
  assert.equal(s.autoApprove, true);
  assert.equal(s.lastExtractChapter, -1);
});

test("设置可保存，抽取间隔被夹到 1-100", () => {
  auto.saveKbAutoSettings("KA1", { enabled: false, everyChapters: 0 }, db);
  let s = auto.getKbAutoSettings("KA1", db);
  assert.equal(s.enabled, false);
  assert.equal(s.everyChapters, 10, "非法值回退到默认");
  auto.saveKbAutoSettings("KA1", { enabled: true, everyChapters: 200, autoApprove: false }, db);
  s = auto.getKbAutoSettings("KA1", db);
  assert.equal(s.everyChapters, 100);
  assert.equal(s.autoApprove, false);
});

test("增量同步：第一次建库，没变化时不再重复写", () => {
  const first = auto.runKbAutoSync("KA1", db, { force: true });
  assert.equal(first.synced, true);
  assert.ok((first.result?.created ?? 0) >= 1, "第一次应建出人物词条");
  assert.equal(kb.countEntries("KA1", db) >= 1, true);

  const second = auto.runKbAutoSync("KA1", db, { force: true });
  assert.equal(second.synced, true);
  assert.equal(second.result?.total, 0, "没有新的来源行时不重复处理");
});

test("增量同步：同步后新增的来源行会被补上", () => {
  addCharacter("KAC2", "KA1", "老周", t + 60_000);
  const r = auto.runKbAutoSync("KA1", db, { force: true });
  assert.equal(r.result?.created, 1);
  const names = kb.listEntries("KA1", db).map((e) => e.name);
  assert.ok(names.includes("老周"));
});

test("关掉自动维护后，写章钩子不再同步", () => {
  newProject("KA2");
  addCharacter("KAC3", "KA2", "只在关闭时出现的人", t);
  auto.saveKbAutoSettings("KA2", { enabled: false }, db);
  assert.equal(kb.countEntries("KA2", db), 0);
  auto.afterChapterWritten("KA2", 1, db);
  assert.equal(kb.countEntries("KA2", db), 0, "关闭状态下不应自动建词条");
});

test("写过但还没初始化：首次维护把游标停在当前章，不自动回抽历史", () => {
  newProject("KA3");
  addChapter("KA3", 1);
  addChapter("KA3", 2);
  addChapter("KA3", 3);
  const state = auto.kbAutoState("KA3", db);
  assert.equal(state.lastWrittenChapter, 3);
  assert.equal(state.extractCursor, 3, "未初始化时游标按当前章显示");
  assert.equal(state.due, false);

  const out = auto.maybeAutoExtract("KA3", db);
  assert.equal(out.started, false);
  assert.match(out.reason, /从第 3 章之后/);
  assert.equal(auto.getKbAutoSettings("KA3", db).lastExtractChapter, 3);
});

test("写满间隔但没有模型时不启动抽取", () => {
  newProject("KA4");
  for (let i = 1; i <= 4; i++) addChapter("KA4", i);
  auto.saveKbAutoSettings("KA4", { lastExtractChapter: 0, everyChapters: 2 }, db);
  const state = auto.kbAutoState("KA4", db);
  assert.equal(state.pendingChapters, 4);
  assert.equal(state.due, true);
  const out = auto.maybeAutoExtract("KA4", db);
  assert.equal(out.started, false);
  assert.equal(out.reason, "未配置模型");
});

test("开章钩子会增量同步（不调模型的那一步）", () => {
  newProject("KA5");
  addChapter("KA5", 1);
  addCharacter("KAC5", "KA5", "阿七", t);
  auto.afterChapterWritten("KA5", 1, db);
  const names = kb.listEntries("KA5", db).map((e) => e.name);
  assert.ok(names.includes("阿七"), "写章后应自动把人物同步进知识库");
});
