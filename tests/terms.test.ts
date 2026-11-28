import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-terms-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const {
  countRealTerms,
  invalidateTermRules,
  sanitizeRealia,
} = await import("../src/core/chapters/realia.ts");
const {
  TermError,
  createTermRule,
  deleteTermRule,
  listTermRules,
  overrideForProject,
  previewTerms,
  resetTermRules,
  updateTermRule,
} = await import("../src/core/chapters/termStore.ts");
const { sanitizeChapterText } = await import("../src/core/chapters/sanitize.ts");

const db = openDb(dbFile);
migrate(db, { quiet: true });

// term_rule.project_id 有外键指向 project(id)，单本覆盖测试要先造几本书
function seedProject(id: string, title = id) {
  const t = Date.now();
  db.prepare(
    `INSERT INTO project (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(id, title, t, t);
}
for (const id of ["book-a", "book-b", "book-c", "book-d", "book-e", "book-f", "book-g", "book-h"]) seedProject(id);

test.after(() => {
  db.close();
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${s}`, { force: true });
});

test("首次迁移把内置词表写进 term_rule，并立刻生效", () => {
  const terms = listTermRules(db);
  assert.ok(terms.length >= 100, `内置词表应有 100+ 条，实际 ${terms.length}`);
  assert.ok(terms.every((t) => t.builtin && t.enabled));
  assert.equal(sanitizeRealia("原主那台破华为手机"), "原主那台破玄枢手机");
  assert.equal(sanitizeRealia("看微信"), "看雁信");
  assert.equal(sanitizeRealia("印着“京东物流”的纸箱"), "印着“京畿速运”的纸箱");
  // 拟声「滴滴」不该被换
  assert.equal(sanitizeRealia("对讲机“滴滴”响了两声"), "对讲机“滴滴”响了两声");
});

test("新增字面量规则后，清洗与计数都用上新词", () => {
  const term = createTermRule({ source: "蓝月亮洗衣液", target: "蓝月亮（虚构）", tag: "日化品牌" }, db);
  assert.equal(term.source, "蓝月亮洗衣液");
  assert.equal(term.builtin, false);
  assert.equal(sanitizeRealia("她拧开一瓶蓝月亮洗衣液"), "她拧开一瓶蓝月亮（虚构）");
  const c = countRealTerms("蓝月亮洗衣液 蓝月亮洗衣液");
  assert.equal(c.count, 2);
  assert.ok(c.tags.includes("日化品牌"));
  deleteTermRule(term.id, db);
  assert.equal(sanitizeRealia("蓝月亮洗衣液"), "蓝月亮洗衣液");
});

test("正则规则支持捕获组引用", () => {
  const term = createTermRule({ source: "老干妈(辣酱)?", target: "老干爹$1", tag: "餐饮品牌", isRegex: true }, db);
  assert.equal(sanitizeRealia("老干妈辣酱"), "老干爹辣酱");
  assert.equal(sanitizeRealia("老干妈"), "老干爹");
  deleteTermRule(term.id, db);
});

test("停用规则不再替换，重新启用后恢复", () => {
  const term = createTermRule({ source: "某某奶茶", target: "某某茶饮", tag: "餐饮品牌" }, db);
  assert.equal(sanitizeRealia("一杯某某奶茶"), "一杯某某茶饮");
  updateTermRule(term.id, { enabled: false }, db);
  assert.equal(sanitizeRealia("一杯某某奶茶"), "一杯某某奶茶");
  updateTermRule(term.id, { enabled: true }, db);
  assert.equal(sanitizeRealia("一杯某某奶茶"), "一杯某某茶饮");
  deleteTermRule(term.id, db);
});

test("改原文/替换为即时生效", () => {
  const term = createTermRule({ source: "旧名字", target: "旧代称", tag: "自定义" }, db);
  updateTermRule(term.id, { target: "新代称" }, db);
  assert.equal(sanitizeRealia("旧名字"), "新代称");
  deleteTermRule(term.id, db);
});

test("校验：空原文、空替换、重复原文、坏正则都会报错", () => {
  assert.throws(() => createTermRule({ source: "  ", target: "x" }, db), TermError);
  assert.throws(() => createTermRule({ source: "有原文", target: " " }, db), TermError);
  assert.throws(() => createTermRule({ source: "华为", target: "玄枢2" }, db), TermError);
  assert.throws(() => createTermRule({ source: "华为(", target: "x", isRegex: true }, db), TermError);
});

test("恢复内置默认：builtin 只重置内置，all 连自定义一起清掉", () => {
  const custom = createTermRule({ source: "自定义词A", target: "自定义词B", tag: "自定义" }, db);
  const builtin = listTermRules(db).find((t) => t.builtin)!;
  updateTermRule(builtin.id, { target: "被改坏的内置" }, db);
  resetTermRules("builtin", db);
  assert.equal(
    listTermRules(db).find((t) => t.source === builtin.source)?.target,
    builtin.target,
    "内置规则应恢复默认替换",
  );
  assert.ok(
    listTermRules(db).some((t) => t.id === custom.id),
    "builtin 模式应保留自定义规则",
  );
  resetTermRules("all", db);
  assert.ok(!listTermRules(db).some((t) => t.id === custom.id), "all 模式应清掉自定义规则");
  assert.equal(sanitizeRealia("华为"), "玄枢");
});

test("试改接口返回替换结果、逐条命中与总数", () => {
  const r = previewTerms("华为手机和微信，还有对讲机滴滴两声", db);
  assert.ok(r.output.includes("玄枢手机"));
  assert.ok(r.output.includes("雁信"));
  assert.ok(r.output.includes("滴"));
  assert.ok(r.count >= 2);
  assert.ok(r.hits.some((h) => h.source.includes("华为")));
});

test("章节清洗链路会过名词替换（sanitizeChapterText）", () => {
  const text = "林晚摸出原主那台破华为手机，屏幕裂了一道。她点开微信，看到一条转账记录。";
  const out = sanitizeChapterText(text);
  assert.ok(out.includes("玄枢"));
  assert.ok(out.includes("雁信"));
  assert.ok(!out.includes("华为"));
});

test("所有规则都停用时不会偷偷回退到内置表", () => {
  const before = listTermRules(db);
  for (const t of before) if (t.enabled) updateTermRule(t.id, { enabled: false }, db);
  invalidateTermRules();
  assert.equal(sanitizeRealia("华为"), "华为");
  for (const t of before) if (t.enabled) updateTermRule(t.id, { enabled: true }, db);
  invalidateTermRules();
  assert.equal(sanitizeRealia("华为"), "玄枢");
});

test("单本覆盖：本书改叫法只影响本书，其它书仍用全局", () => {
  const global = listTermRules(db).find((t) => t.source === "华为(手机|机)");
  assert.ok(global, "内置表里应有「华为(手机|机)」这条");
  const ov = overrideForProject(global.id, "book-a", { target: "华伟$1", tag: "手机品牌（本书覆盖）" }, db);
  assert.equal(ov.scope, "project");
  assert.equal(ov.projectId, "book-a");

  assert.equal(sanitizeRealia("破华为手机", "book-a"), "破华伟手机");
  assert.equal(sanitizeRealia("破华为手机", "book-b"), "破玄枢手机");
  assert.equal(sanitizeRealia("破华为手机"), "破玄枢手机");

  // 本书视角能看到「已被覆盖」标记
  const forA = listTermRules(db, "book-a");
  const globalRowForA = forA.find((t) => t.source === "华为(手机|机)" && t.scope === "global");
  assert.equal(globalRowForA?.overriddenByProject, true);
  const forB = listTermRules(db, "book-b");
  assert.equal(forB.find((t) => t.source === "华为(手机|机)" && t.scope === "global")?.overriddenByProject, false);

  // 门禁 27 也按本书规则计数：本书已换成「华伟」，再拿华伟去数就不该算命中
  assert.equal(countRealTerms("破华伟手机", "book-a").count, 0);
  assert.equal(countRealTerms("破华为手机", "book-a").count, 1);

  deleteTermRule(ov.id, db);
  assert.equal(sanitizeRealia("破华为手机", "book-a"), "破玄枢手机");
});

test("单本覆盖：本书把某条全局规则停用后，本书不再替换，别的书照旧", () => {
  const global = listTermRules(db).find((t) => t.source === "微信");
  assert.ok(global);
  const off = overrideForProject(global.id, "book-c", { enabled: false }, db);
  assert.equal(off.enabled, false);
  assert.equal(sanitizeRealia("看微信", "book-c"), "看微信");
  assert.equal(sanitizeRealia("看微信", "book-d"), "看雁信");
  deleteTermRule(off.id, db);
  assert.equal(sanitizeRealia("看微信", "book-c"), "看雁信");
});

test("单本新增规则只作用于本书；清空本书覆盖不动全局", () => {
  const own = createTermRule({ projectId: "book-e", source: "白猫洗洁精", target: "白喵洗洁精", tag: "日化品牌" }, db);
  assert.equal(own.scope, "project");
  assert.equal(sanitizeRealia("白猫洗洁精", "book-e"), "白喵洗洁精");
  assert.equal(sanitizeRealia("白猫洗洁精", "book-f"), "白猫洗洁精");

  const whileGlobal = listTermRules(db).length;
  resetTermRules("all", db, "book-e");
  assert.equal(listTermRules(db).length, whileGlobal);
  assert.equal(sanitizeRealia("白猫洗洁精", "book-e"), "白猫洗洁精");
});

test("章节清洗链路把 projectId 传给词表", () => {
  const global = listTermRules(db).find((t) => t.source === "三星");
  assert.ok(global);
  const ov = overrideForProject(global.id, "book-g", { target: "曜辰记" }, db);
  const text = "她用的是那台旧三星。";
  assert.ok(sanitizeChapterText(text, "book-g").includes("曜辰记"));
  assert.ok(sanitizeChapterText(text, "book-h").includes("曜辰"));
  deleteTermRule(ov.id, db);
});
