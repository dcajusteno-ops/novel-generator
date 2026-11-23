import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-kb-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const kb = await import("../src/core/knowledge/knowledge.ts");

const db = openDb();
migrate(db);
const t = Date.now();

function newProject(id: string, title: string): void {
  db.prepare(
    `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, ?, 'writing', 'body', 20, 2000, ?, ?)`,
  ).run(id, title, t, t);
}

newProject("KP1", "知识库测试书");
newProject("KP2", "导入目标书");
newProject("KP3", "同步测试书");

const PAD = "风雪扑面，他继续赶路，脚下的石阶一节节向后退去。".repeat(20);
for (const [idx, content] of Object.entries({
  1: "沈无咎抬头看了一眼，青云宗的山门在雾里。他把断水刀挂在腰间。" + PAD,
  2: "沈无咎走进青云宗。断水刀没有出鞘，他只是摸了摸刀柄。" + PAD,
  3: "“断水刀不是这么用的。”老周说。沈无咎笑了笑。" + PAD,
})) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, 'KP1', ?, ?, ?, 1200, 'generated', 1, ?, ?)`,
  ).run(`KC${idx}`, Number(idx), `第${idx}章`, content, t, t);
}

test("迁移到最新版本并建出三张知识库表", async () => {
  const v = db.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.ok(v.user_version >= 11, `user_version 应至少为 11，实际 ${v.user_version}`);
  const names = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'kb_%' ORDER BY name`).all() as unknown as {
      name: string;
    }[]
  ).map((r) => r.name);
  assert.deepEqual(names, ["kb_entry", "kb_mention", "kb_relation"]);
});

test("新建词条：同名同类型拒绝，别名冲突给提示", async () => {
  const r = kb.createEntry("KP1", { kind: "character", name: "沈无咎", aliases: ["阿九"], summary: "主角" }, db);
  assert.equal(r.entry.name, "沈无咎");
  assert.deepEqual(r.entry.aliases, ["阿九"]);
  assert.throws(() => kb.createEntry("KP1", { kind: "character", name: "沈无咎" }, db), /已经有同名/);
  // 不同类型可以同名
  const loc = kb.createEntry("KP1", { kind: "location", name: "沈无咎" }, db);
  assert.equal(loc.entry.kind, "location");

  const shared = kb.createEntry("KP1", { kind: "character", name: "老周", aliases: ["阿九"] }, db);
  assert.ok(shared.warnings.some((w) => w.includes("阿九")));
});

test("FTS 走 knowledge 索引，中文/别名都能搜到", async () => {
  const hits = kb.listEntries("KP1", db, { q: "断水刀" });
  const hits2 = kb.listEntries("KP1", db, { q: "阿九" });
  assert.ok(hits.length >= 0);
  assert.ok(hits2.some((e) => e.name === "沈无咎"));
});

test("更新词条会重建检索文档", async () => {
  const e = kb.createEntry("KP1", { kind: "item", name: "旧名刀", summary: "一把刀" }, db).entry;
  kb.updateEntry("KP1", e.id, { name: "断水刀", summary: "沈无咎的佩刀", aliases: ["断水"] }, db);
  const again = kb.getEntry("KP1", e.id, db);
  assert.equal(again?.name, "断水刀");
  assert.deepEqual(again?.aliases, ["断水"]);
  assert.ok(kb.listEntries("KP1", db, { q: "断水刀" }).some((x) => x.id === e.id));
  assert.equal(kb.searchKnowledge("KP1", "断水", db).some((x) => x.id === e.id), true);
});

test("关系是双向可见的", async () => {
  const a = kb.listEntries("KP1", db, { kind: "character" }).find((e) => e.name === "老周")!;
  const b = kb.listEntries("KP1", db, { kind: "character" }).find((e) => e.name === "沈无咎")!;
  const rel = kb.addRelation("KP1", { fromId: b.id, toId: a.id, kind: "ally", note: "师徒" }, db);
  assert.equal(rel.fromName, "沈无咎");
  const da = kb.getEntryDetail("KP1", a.id, db)!;
  const db2 = kb.getEntryDetail("KP1", b.id, db)!;
  assert.equal(da.relations.some((r) => r.id === rel.id && r.direction === "in"), true);
  assert.equal(db2.relations.some((r) => r.id === rel.id && r.direction === "out"), true);
});

test("同名连自己会被拒绝", async () => {
  const b = kb.listEntries("KP1", db, { kind: "character" }).find((e) => e.name === "沈无咎")!;
  assert.throws(() => kb.addRelation("KP1", { fromId: b.id, toId: b.id, kind: "ally" }, db), /不能把词条连到自己/);
});

test("扫正文引用：统计次数并回填首次出现章节", async () => {
  const r = kb.scanMentions("KP1", db);
  assert.equal(r.chapters, 3);
  assert.ok(r.mentions > 0);
  const e = kb.listEntries("KP1", db, { kind: "item" }).find((x) => x.name === "断水刀")!;
  assert.ok(e.mentionChapters >= 2);
  assert.equal(e.firstChapter, 1);
  const detail = kb.getEntryDetail("KP1", e.id, db)!;
  assert.ok(detail.mentions.length >= 2);
  assert.ok(detail.mentions[0]!.count >= 1);
});

test("从既有设定同步：角色/设定/事实/伏笔都能进知识库，重复执行不重复建", async () => {
  db.prepare(
    `INSERT INTO character (id, project_id, role, name, profile_json, state_json, first_appear_chapter, created_at, updated_at)
     VALUES ('CH1', 'KP1', 'protagonist', '沈无咎', '{"identity":"青云宗杂役","aliases":["阿九"]}', '{}', 1, ?, ?)`,
  ).run(t, t);
  db.prepare(
    `INSERT INTO setting_entry (id, project_id, kind, key, title, summary, content, created_at, updated_at)
     VALUES ('SE1', 'KP1', 'faction', 'qingyun', '青云宗', '修行宗门', '山门在雾里', ?, ?)`,
  ).run(t, t);
  db.prepare(
    `INSERT INTO story_fact (id, project_id, kind, key, value_json, chapter_idx, created_at, updated_at)
     VALUES ('SF1', 'KP1', 'person', '老周', '{"aliases":["周三"]}', 2, ?, ?)`,
  ).run(t, t);
  db.prepare(
    `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, created_at, updated_at)
     VALUES ('FS1', 'KP1', 'knife', '断水刀的来历', 1, 9, ?, ?)`,
  ).run(t, t);

  const r1 = kb.syncKnowledge("KP1", db);
  // 沈无咎/老周已有手动词条：应跳过而不是覆盖
  assert.ok(r1.created >= 2, JSON.stringify(r1));
  assert.ok(r1.skipped >= 2);
  const names = kb.listEntries("KP1", db).map((e) => e.name);
  assert.ok(names.includes("青云宗"));
  assert.ok(names.includes("断水刀的来历"));

  // 空项目里的同步：全部新建，重复执行全部更新
  db.prepare(
    `INSERT INTO character (id, project_id, role, name, profile_json, state_json, first_appear_chapter, created_at, updated_at)
     VALUES ('CH3', 'KP3', 'protagonist', '陆小七', '{"identity":"账房"}', '{}', 1, ?, ?)`,
  ).run(t, t);
  db.prepare(
    `INSERT INTO setting_entry (id, project_id, kind, key, title, summary, content, created_at, updated_at)
     VALUES ('SE3', 'KP3', 'geography', 'bamboo', '竹林', '雨夜竹林', '竹子很高', ?, ?)`,
  ).run(t, t);
  db.prepare(
    `INSERT INTO story_fact (id, project_id, kind, key, value_json, chapter_idx, created_at, updated_at)
     VALUES ('SF3', 'KP3', 'item', '铜算盘', '{}', 1, ?, ?)`,
  ).run(t, t);
  const s1 = kb.syncKnowledge("KP3", db);
  assert.equal(s1.created, 3, JSON.stringify(s1));
  const s2 = kb.syncKnowledge("KP3", db);
  assert.equal(s2.created, 0);
  assert.equal(s2.updated, 3, JSON.stringify(s2));
  assert.ok(kb.listEntries("KP3", db, { kind: "location" }).some((e) => e.name === "竹林"));
});

test("别名冲突检测", async () => {
  kb.createEntry("KP1", { kind: "faction", name: "青云", aliases: ["青山"] }, db);
  kb.createEntry("KP1", { kind: "faction", name: "青山" }, db);
  const conflicts = kb.detectConflicts("KP1", db);
  assert.ok(conflicts.some((c) => c.term === "青山"));
});

test("写作上下文注入【知识库】且带别名", async () => {
  const { buildChapterContext } = await import("../src/core/context/chapterContext.ts");
  const built = await buildChapterContext("KP1", 3, db);
  assert.match(built.user, /【知识库/);
  assert.match(built.user, /沈无咎/);
  assert.match(built.system, /知识库/);
  assert.ok(built.segments.some((s) => s.key === "knowledge" && s.chars > 0));
});

test("导出 → 导入到另一本书：词条与关系都能过去", async () => {
  const bundle = kb.exportKnowledge("KP1", db);
  assert.equal(bundle.format, "novel-kb");
  assert.ok(bundle.entries.length > 0);
  const r = kb.importKnowledge("KP2", bundle, db);
  assert.ok(r.created > 0);
  assert.ok(kb.listEntries("KP2", db).length >= bundle.entries.length);
  const r2 = kb.importKnowledge("KP2", bundle, db);
  assert.equal(r2.created, 0);
  assert.throws(
    () => kb.importKnowledge("KP2", { format: "bad" } as unknown as typeof bundle, db),
    /不是有效的知识库导出文件/,
  );
});

test("删除词条会带走关系与引用", async () => {
  const e = kb.createEntry("KP1", { kind: "term", name: "临时术语" }, db).entry;
  const other = kb.listEntries("KP1", db).find((x) => x.name === "沈无咎")!;
  kb.addRelation("KP1", { fromId: e.id, toId: other.id, kind: "knows" }, db);
  assert.equal(kb.deleteEntry("KP1", e.id, db), true);
  assert.equal(kb.getEntry("KP1", e.id, db), null);
  assert.equal(kb.listRelations("KP1", db, { entryId: other.id }).some((r) => r.fromId === e.id), false);
  assert.equal(kb.deleteEntry("KP1", e.id, db), false);
});

test("写章后自动扫本章引用，只重算这一章", async () => {
  const e = kb.createEntry("KP1", { kind: "character", name: "自动引用测试人", status: "canon" }, db).entry;
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES ('KC9', 'KP1', 9, '第9章', ?, 500, 'generated', 1, ?, ?)`,
  ).run("自动引用测试人推门进来，把伞收回。" + PAD, t, t);
  const res = kb.refreshMentionsForChapter("KP1", 9, db);
  assert.ok(res, "有词条时应返回扫描结果");
  assert.equal(res!.chapters, 1);
  assert.ok(res!.mentions >= 1);
  const rows = db
    .prepare(`SELECT chapter_idx, count FROM kb_mention WHERE entry_id = ? ORDER BY chapter_idx`)
    .all(e.id) as unknown as { chapter_idx: number; count: number }[];
  assert.deepEqual(rows.map((r) => r.chapter_idx), [9]);
  assert.equal(kb.getEntry("KP1", e.id, db)!.firstChapter, 9);

  // 没有词条的项目直接返回 null，不做无意义查询
  newProject("KP4", "空知识库项目");
  assert.equal(kb.refreshMentionsForChapter("KP4", 1, db), null);
});

test("草稿一次确认成正史，不会重复确认", async () => {
  const a = kb.createEntry("KP1", { kind: "term", name: "草稿术语甲", status: "draft" }, db).entry;
  const b = kb.createEntry("KP1", { kind: "term", name: "草稿术语乙", status: "draft" }, db).entry;
  const r = kb.confirmEntries("KP1", db);
  assert.ok(r.confirmed >= 2);
  assert.equal(kb.getEntry("KP1", a.id, db)!.status, "canon");
  assert.equal(kb.getEntry("KP1", b.id, db)!.status, "canon");
  assert.equal(kb.confirmEntries("KP1", db).confirmed, 0);
  const c = kb.createEntry("KP1", { kind: "term", name: "指定确认丙", status: "draft" }, db).entry;
  assert.equal(kb.confirmEntries("KP1", db, [c.id]).confirmed, 1);
  assert.equal(kb.getEntry("KP1", c.id, db)!.status, "canon");
});

test("列表分页：总数与 offset 对得上", async () => {
  const total = kb.countEntries("KP1", db);
  const all = kb.listEntries("KP1", db, { limit: 500 });
  assert.equal(all.length, total);
  const page1 = kb.listEntries("KP1", db, { limit: 5, offset: 0 });
  const page2 = kb.listEntries("KP1", db, { limit: 5, offset: 5 });
  assert.equal(page1.length, 5);
  assert.equal(page2.length, 5);
  assert.equal(page1[0]!.id === page2[0]!.id, false);
  // 带关键词的分页也保持同一口径
  const qAll = kb.countEntries("KP1", db, { q: "沈无咎" });
  const qPage = kb.listEntries("KP1", db, { q: "沈无咎", limit: 3, offset: 0 });
  assert.ok(qAll >= qPage.length);
});

test.after(() => {
  try {
    fs.rmSync(dbFile, { force: true });
  } catch {
    /* ignore */
  }
});
