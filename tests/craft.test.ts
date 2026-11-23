import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-craft-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const store = await import("../src/core/craft/store.ts");
const retrieval = await import("../src/core/craft/retrieval.ts");
const seed = await import("../src/core/craft/seed.ts");
const methods = await import("../src/core/craft/methods.ts");
const genres = await import("../src/core/craft/genres.ts");

const db = openDb();
migrate(db);
const t = Date.now();

function newProject(id: string, title: string, channel = "男频", genre = "都市"): void {
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'writing', 'body', 20, 2000, ?, ?)`,
  ).run(id, title, channel, genre, t, t);
}

newProject("CP1", "写作知识库测试书");

// 一章正文，供 chapterContext 用
db.prepare(
  `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
   VALUES ('CC1', 'CP1', 1, '第1章', ?, 1200, 'generated', 1, ?, ?)`,
).run("他抬头看了看天，雨还没停。街口的霓虹在积水里碎成一片。".repeat(40), t, t);

test("迁移到最新版本并建出写作知识库表、全文索引与向量表", async () => {
  const v = db.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.ok(v.user_version >= 14, `user_version 应 >= 14，实际 ${v.user_version}`);
  const names = (
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name IN ('craft_doc','craft_fts','craft_vec') ORDER BY name`,
      )
      .all() as unknown as { name: string }[]
  ).map((r) => r.name);
  assert.deepEqual(names, ["craft_doc", "craft_fts", "craft_vec"]);
});

test("播种内置知识：技能小节、题材配方与网文方法论都进库，重复播种幂等", async () => {
  const first = seed.seedCraftLibrary(db);
  assert.ok(first.total >= 200, `播种条数应不少于 200（技能 55 + 配方 8 + 分类 34 + 方法论 104），实际 ${first.total}`);
  assert.equal(first.methods, methods.CRAFT_METHODS.length, "内置网文方法论条数应与数据文件一致");
  assert.ok(first.created > 0);
  const stats = store.craftStats(db);
  assert.ok(stats.total >= 200);
  assert.ok((stats.byKind.methodology ?? 0) > 0);
  assert.ok((stats.byKind.template ?? 0) > 0);
  assert.ok((stats.bySource.skills ?? 0) > 0);

  const second = seed.seedCraftLibrary(db);
  assert.equal(second.created, 0, "第二次播种不应新增");
  assert.equal(second.updated, second.total, "第二次播种应全部走更新");
});

test("内置方法论按频道隔离：女频检索拿不到男频专属条目", async () => {
  seed.seedCraftLibrary(db);
  const female = store.listCraftDocs(db, { channel: "女频", limit: 500 }).docs;
  assert.ok(female.some((d) => d.title.includes("安全感")), "女频库应有「安全感」条目");
  assert.ok(!female.some((d) => d.channel === "男频"), "女频筛选不应出现男频频道条目");

  // 焦点命中男频专属条目，但频道是女频：不应被带回
  const hits = await retrieval.selectCraftDocs(db, {
    stage: "chapter",
    channel: "女频",
    focus: "狠压式装逼",
    limit: 4,
  });
  assert.ok(hits.length > 0);
  assert.ok(
    !hits.some((h) => h.doc.title.includes("狠压式装逼")),
    "女频项目不应注入男频专属方法论",
  );
  assert.ok(hits.every((h) => h.doc.channel === "" || h.doc.channel === "女频"));

  // 男频项目应能拿到
  const maleHits = await retrieval.selectCraftDocs(db, {
    stage: "chapter",
    channel: "男频",
    focus: "狠压式装逼",
    limit: 4,
  });
  assert.ok(maleHits.some((h) => h.doc.title.includes("狠压式装逼")), "男频项目应命中男频方法论");
});

test("题材家族归类：分类名、项目题材、近似写法都能归到同一族", async () => {
  assert.equal(genres.genreFamilyOf("传统玄幻"), "玄幻");
  assert.equal(genres.genreFamilyOf("玄幻"), "玄幻");
  assert.equal(genres.genreFamilyOf("幻言"), "快穿", "番茄分类名「幻言」应归到快穿族");
  assert.equal(genres.genreFamilyOf("快穿"), "快穿");
  assert.equal(genres.genreFamilyOf("玄幻言情"), "古言", "精确匹配优先，不能被「玄幻」抢先");
  assert.equal(genres.genreFamilyOf("豪门总裁"), "豪门");
  assert.equal(genres.genreFamilyOf(""), "", "空题材不归类");
  assert.equal(genres.genreFamilyOf("赛博朋克修仙"), "仙侠", "未登记写法的宽松匹配");
  assert.deepEqual(genres.genreCandidatesOf("传统玄幻").sort(), ["传统玄幻", "玄幻"].sort());
  assert.ok(genres.aliasesOfFamily("快穿").includes("系统"));
});

test("题材专属方法论按题材隔离：别的题材拿不到，通用条目仍可用", async () => {
  seed.seedCraftLibrary(db);
  const pick = async (genre: string) =>
    retrieval.selectCraftDocs(db, {
      stage: "opening.plan",
      channel: "男频",
      genre,
      focus: "宗门 逐出 灵根 废柴",
      limit: 4,
    });

  // 玄幻项目：应当能命中玄幻专属条目（项目题材写法「传统玄幻」也要归到「玄幻」）
  const xuanhuan = await pick("传统玄幻");
  assert.ok(
    xuanhuan.some((h) => h.doc.genre === "玄幻"),
    "玄幻项目应命中玄幻专属方法论",
  );

  // 都市项目：拿不到玄幻专属条目
  const urban = await pick("都市");
  assert.ok(urban.length > 0, "都市项目至少应有通用条目可用");
  assert.ok(
    !urban.some((h) => h.doc.genre === "玄幻"),
    "都市项目不应注入玄幻题材方法论",
  );

  // 未登记题材：只拿通用条目，不误拿任何题材专属
  const unknown = await pick("赛博朋克枪战");
  assert.ok(unknown.length > 0, "未知题材仍应有通用方法论兜底");
  assert.ok(
    unknown.every((h) => h.doc.genre === "" || h.doc.genre === "通用"),
    "未知题材只能拿通用条目",
  );
});

test("新建自定义条目：同类型重名拒绝，未知类型报错", async () => {
  const r = store.createCraftDoc(db, {
    kind: "methodology",
    title: "每章结尾留一个未解的问题",
    summary: "结尾别收干净，留钩子。",
    body: "结尾要留一个读者想知道答案的问题，可以是身份、动机或结果。",
    stage: "chapter",
    importance: 4,
    tags: ["钩子", "节奏"],
  });
  assert.equal(r.doc.title, "每章结尾留一个未解的问题");
  assert.deepEqual(r.doc.tags, ["钩子", "节奏"]);
  assert.equal(r.doc.source, "manual");

  assert.throws(
    () => store.createCraftDoc(db, { kind: "methodology", title: "每章结尾留一个未解的问题" }),
    /已存在同类同名/,
  );
  assert.throws(() => store.createCraftDoc(db, { kind: "bogus" as never, title: "x" }), /未知的知识类型/);
});

test("全文检索能按标题与摘要命中", async () => {
  const list = store.listCraftDocs(db, { q: "钩子", limit: 20 });
  assert.ok(list.docs.some((d) => d.title === "每章结尾留一个未解的问题"));
  const hits = store.searchCraftDocs(db, "未解的问题", 10);
  assert.ok(hits.length > 0);
  assert.ok(hits[0].title.includes("未解"));
});

test("检索按阶段收窄：只给「立项」用的条目不会进「正文」", async () => {
  const briefOnly = store.createCraftDoc(db, {
    kind: "methodology",
    title: "立项阶段独有的独家提示ZZQ",
    summary: "只服务立项。",
    body: "这条只标记给 brief 阶段，不应出现在正文注入里。",
    stage: "brief",
    importance: 5,
  }).doc;

  const hits = await retrieval.selectCraftDocs(db, { stage: "chapter", limit: 6 });
  assert.ok(hits.length > 0);
  assert.ok(!hits.some((h) => h.doc.id === briefOnly.id), "brief 阶段条目不应进入 chapter 检索");
  for (const h of hits) {
    assert.ok(["chapter", "any", ""].includes(h.doc.stage), `阶段不符：${h.doc.title} → ${h.doc.stage}`);
  }
});

test("注入块格式正确，并累计使用次数", async () => {
  const block = await retrieval.renderCraftBlock(db, { stage: "chapter", focus: "结尾钩子", maxChars: 700 });
  assert.ok(block.startsWith("【写作知识库"), block.slice(0, 40));
  assert.match(block, /- \[方法论\] /);

  const before = store.searchCraftDocs(db, "未解的问题", 1)[0];
  const prev = before ? store.getCraftDoc(db, before.id)?.usageCount ?? 0 : 0;
  await retrieval.renderCraftBlock(db, { stage: "chapter", focus: "未解的问题", maxChars: 700 });
  const after = store.getCraftDoc(db, before.id)?.usageCount ?? 0;
  assert.ok(after > prev, `使用次数应增加：${prev} → ${after}`);

  // 预览（touch:false）不应计数
  await retrieval.renderCraftBlock(db, { stage: "chapter", focus: "未解的问题", maxChars: 700, touch: false });
  assert.equal(store.getCraftDoc(db, before.id)?.usageCount, after);
});

test("归档条目不再参与注入", async () => {
  const doc = store.createCraftDoc(db, {
    kind: "case",
    title: "归档用的拆书案例ZZQ",
    summary: "测试归档。",
    body: "这条会被归档，归档后不应出现在检索结果里。",
    stage: "chapter",
    importance: 5,
  }).doc;
  assert.ok((await retrieval.selectCraftDocs(db, { stage: "chapter", focus: "归档用的拆书案例ZZQ", limit: 6 })).some((h) => h.doc.id === doc.id));
  store.updateCraftDoc(db, doc.id, { status: "archived" });
  const hits = await retrieval.selectCraftDocs(db, { stage: "chapter", focus: "归档用的拆书案例ZZQ", limit: 6 });
  assert.ok(!hits.some((h) => h.doc.id === doc.id));
});

test("锁定条目不允许删除，普通条目删除后检索不到", async () => {
  const locked = store.createCraftDoc(db, {
    kind: "methodology",
    title: "锁定条目ZZQ",
    body: "锁定的条目删不掉。",
    stage: "any",
    locked: true,
  }).doc;
  assert.throws(() => store.deleteCraftDoc(db, locked.id), /锁定/);
  assert.ok(store.getCraftDoc(db, locked.id));

  const free = store.createCraftDoc(db, { kind: "fragment", title: "可删除片段ZZQ", body: "随手记的片段。" }).doc;
  store.deleteCraftDoc(db, free.id);
  assert.equal(store.getCraftDoc(db, free.id), null);
});

test("粘贴导入：sections 模式按二级标题拆条", async () => {
  const text = [
    "# 写作笔记",
    "",
    "## 开篇必须异常",
    "第一段就要让主角遇到不该发生的事，读者才会往下看。",
    "",
    "## 对话要藏信息",
    "对话里每个人都在回避真正的答案，信息要漏一半。",
  ].join("\n");
  const r = store.importCraftText(db, { text, mode: "sections", kind: "methodology", stage: "chapter" });
  assert.equal(r.created, 2);
  assert.deepEqual(
    r.docs.map((d) => d.title),
    ["开篇必须异常", "对话要藏信息"],
  );
  assert.equal(r.docs[0].source, "import");

  const single = store.importCraftText(db, { text: "整段导入的素材片段，只作为一条。", title: "素材片段ZZQ" });
  assert.equal(single.created, 1);
  assert.equal(single.docs[0].title, "素材片段ZZQ");

  assert.throws(() => store.importCraftText(db, { text: "   " }), /内容为空/);
});

test("导出 → 导入同一库是幂等更新，坏格式报错", async () => {
  const bundle = store.exportCraft(db);
  assert.equal(bundle.format, "novel-craft");
  assert.equal(bundle.version, 1);
  assert.ok(bundle.items.length >= 55);

  const again = store.importCraft(db, bundle);
  assert.equal(again.created, 0, "同库回导不应新增");
  assert.equal(again.updated, bundle.items.length);

  assert.throws(() => store.importCraft(db, { format: "nope", items: [] }), /不是有效的写作知识库导出文件/);
});

test("章节上下文会带上【写作知识库】与铁律 24，且不占用 user 正文段落", async () => {
  const { buildChapterContext } = await import("../src/core/context/chapterContext.ts");
  const built = await buildChapterContext("CP1", 1, db);
  assert.match(built.system, /【写作知识库 · 本次参考/);
  assert.match(built.system, /【写作知识库】是写法参考/);
  assert.ok(!built.user.includes("【写作知识库"), "参考块只进 system，不挤占 user");
});

test("拆书分块：按「第 N 章」切块并保留章节标签", async () => {
  const deconstruct = await import("../src/core/craft/deconstruct.ts");
  const chapterBody = "雨夜里，他站在门外，指节抵着门框。".repeat(100);
  const text = ["第一章 归来的少年", chapterBody, "第二章 第一次交锋", chapterBody, "第三章 暗线", chapterBody].join("\n");
  const blocks = deconstruct.splitIntoBlocks(text, { blockChars: 2000 });
  assert.equal(blocks.length, 3);
  assert.match(blocks[0].label, /第一章/);
  assert.match(blocks[2].label, /第三章/);
  assert.ok(
    blocks.every((b) => b.chars > 0 && b.chars <= 3000),
    "每块应控制在分析区间内",
  );

  const single = deconstruct.splitIntoBlocks("没 有 标 题 的 正 文".repeat(500), { blockChars: 2000 });
  assert.ok(single.length >= 2, "没有章节标题时应按长度切片");
  assert.match(single[0].label, /^全文/);
  assert.deepEqual(deconstruct.splitIntoBlocks("   \n\n  "), []);
});

test("拆书任务：正文过短拒绝、任务可查可取消、取消对已结束任务无效", async () => {
  const deconstruct = await import("../src/core/craft/deconstruct.ts");
  assert.throws(
    () => deconstruct.startDeconstruct(db, { title: "太短的书", text: "只有几个字".repeat(5) }),
    /正文太短/,
  );

  const id = deconstruct.createCraftJob(db, "测试拆书任务");
  const job = deconstruct.getCraftJob(db, id);
  assert.equal(job?.status, "running");
  assert.equal(job?.title, "测试拆书任务");
  assert.ok(deconstruct.listCraftJobs(db, 10).some((j) => j.id === id));

  assert.equal(deconstruct.requestCraftJobCancel(db, id), true);
  assert.equal(deconstruct.requestCraftJobCancel(db, "NO_SUCH_JOB"), false);
  assert.equal(deconstruct.getCraftJob(db, "NO_SUCH_JOB"), null);
});

test("网页抓取文本清洗：去脚本样式、块级标签转换行、解实体", async () => {
  const deconstruct = await import("../src/core/craft/deconstruct.ts");
  const html = [
    "<html><head><style>body{color:red}</style><script>alert('x')</script></head>",
    "<body><h1>第一章 起</h1><p>他推开门&amp;看见灯。</p>",
    "<div>第二段&nbsp;带空格&#33;</div><br/><p>结尾 &quot;引号&quot;</p></body></html>",
  ].join("");
  const text = deconstruct.stripHtmlToText(html);
  assert.ok(!text.includes("alert"), "脚本应被移除");
  assert.ok(!text.includes("color:red"), "样式应被移除");
  assert.match(text, /第一章 起/);
  assert.match(text, /他推开门&看见灯。/);
  assert.match(text, /第二段 带空格!/);
  assert.match(text, /结尾 "引号"/);
  assert.equal(deconstruct.stripHtmlToText(""), "");
});

test("兜底至少带一个具体案例，不再全是通用方法论", async () => {
  const retrieval = await import("../src/core/craft/retrieval.ts");
  const created = store.createCraftDoc(db, {
    kind: "case",
    title: "测试案例·赢了之后立刻给羞辱",
    summary: "主角小胜后必须马上吃一次与战功无关的亏",
    body: "证据位置：测试案例\n做法：小胜后立刻安排与战功无关的挫折\n为什么有效：把爽感转成憋屈\n怎么迁移：升级流第一章内必须有一次赢了却被看不起",
    stage: "chapter",
    importance: 5,
  });
  const hits = await retrieval.selectCraftDocs(db, { stage: "chapter", focus: "zzzz不存在的焦点词", limit: 3 });
  assert.equal(hits.length, 3);
  assert.ok(
    hits.some((h) => h.doc.kind === "case"),
    "焦点没命中时应把一条案例换进兜底",
  );
  assert.ok(hits.some((h) => h.doc.id === created.doc.id), "换进来的应是同阶段案例");

  const noCase = await retrieval.selectCraftDocs(db, { stage: "chapter", focus: "zzzz不存在的焦点词", limit: 3, kinds: ["methodology"] });
  assert.ok(noCase.every((h) => h.doc.kind === "methodology"), "限定类型时不应强行插案例");
});

test("新接的四个阶段都有可注入的内容（开篇正文 / 去 AI 味 / 章节质检 / 全文检测）", async () => {
  seed.seedCraftLibrary(db);
  const docs = store.listCraftDocs(db, { limit: 500 }).docs;
  const stages = new Set(docs.map((d) => d.stage));
  for (const s of ["opening.draft", "chapter.deslop", "chapter.audit", "wholebook.audit"]) {
    assert.ok(stages.has(s), `播种里应有 ${s} 阶段的条目，否则接了也拿不到东西`);
  }
});

test("去 AI 味提示确实拼进了写作知识库", async () => {
  const deslop = await import("../src/core/chapters/deslop.ts");
  const plain = deslop.deslopSystemPrompt("【技能小节】", "");
  assert.ok(plain.includes("【技能小节】"));
  assert.ok(!plain.includes("【写作知识库"));
  const withCraft = deslop.deslopSystemPrompt("【技能小节】", "【写作知识库 · 本次参考（可借鉴结构，不得照抄句子）】\n- [方法论] 删副词");
  assert.ok(withCraft.includes("【技能小节】"), "技能小节不能被知识库挤掉");
  assert.ok(withCraft.includes("【写作知识库 · 本次参考"));
});

test("章节质检 / 全文检测的系统提示可以追加写作知识库", async () => {
  const audit = await import("../src/core/audit/audit.ts");
  assert.equal(audit.appendAuditCraft("BASE", ""), "BASE");
  assert.equal(audit.appendAuditCraft("BASE", "CRAFT"), "BASE\n\nCRAFT");
});

test("黄金三章起草走 opening.draft 阶段，能取到开篇专属条目", async () => {
  seed.seedCraftLibrary(db);
  const created = store.createCraftDoc(db, {
    kind: "methodology",
    title: "测试·黄金三章第一页必须出事",
    summary: "前 300 字内必须发生一件不可忽略的事",
    body: "做法：第一段就让人被拦下/被退婚/被砸招牌\n为什么有效：读者没有耐心等背景\n怎么迁移：凡是第一章先写环境的，改成本事前置",
    stage: "opening.draft",
    importance: 5,
  });
  const hits = await retrieval.selectCraftDocs(db, { stage: "opening.draft", focus: "zzzz不存在的焦点词", limit: 3 });
  assert.ok(hits.some((h) => h.doc.id === created.doc.id), "opening.draft 阶段应优先取到开篇专属条目");

  const { buildChapterContext } = await import("../src/core/context/chapterContext.ts");
  const opening = await buildChapterContext("CP1", 1, db, { craftStage: "opening.draft" });
  assert.ok(opening.system.includes("【写作知识库 · 本次参考"));
  assert.ok(opening.system.includes("黄金三章第一页必须出事"), "开篇起草的提示里应带开篇方法论");

  const normal = await buildChapterContext("CP1", 1, db);
  assert.ok(normal.system.includes("【写作知识库 · 本次参考"), "普通章节仍有写作知识库");
});

test("列表分页：offset 与 total 对得上", async () => {
  const all = store.listCraftDocs(db, { limit: 500 });
  const p1 = store.listCraftDocs(db, { limit: 10, offset: 0 });
  const p2 = store.listCraftDocs(db, { limit: 10, offset: 10 });
  assert.equal(p1.docs.length, 10);
  assert.equal(p2.docs.length, 10);
  assert.equal(p1.total, all.total, "分页时的 total 应是全量条数，不是当前页条数");
  assert.ok(all.total > 20);
  assert.notEqual(p1.docs[0]!.id, p2.docs[0]!.id);
  const p3 = store.listCraftDocs(db, { limit: 10, offset: all.total });
  assert.equal(p3.docs.length, 0);
});

test("检索不只看字面：焦点说「打脸」也能命中写「羞辱」的条目", async () => {
  const syn = await import("../src/core/craft/synonyms.ts");
  assert.ok(syn.expandFocusTerms("打脸").includes("羞辱"));
  assert.deepEqual(syn.expandFocusTerms("   "), []);
  const doc = store.createCraftDoc(db, {
    kind: "case",
    title: "测试·赢了之后立刻被羞辱",
    summary: "小胜之后马上挨一巴掌，读者才愿意追下一章",
    body: "证据位置：第 3 章宗门大比\n做法：赢了先给笑脸，下一段就打回去",
    stage: "chapter",
    importance: 4,
  }).doc;
  const hits = await retrieval.selectCraftDocs(db, { stage: "chapter", focus: "打脸", kinds: ["case"], limit: 4 });
  assert.ok(
    hits.some((h) => h.doc.id === doc.id),
    "同义扩展应命中：焦点是打脸，条目里写的是羞辱",
  );
  const literal = store.searchCraftDocs(db, "打脸", 100);
  assert.ok(literal.some((h) => h.id === doc.id), "搜索接口同样走同义扩展");

  // 字面命中优先于同义补位
  const exact = store.createCraftDoc(db, {
    kind: "case",
    title: "测试·打脸要打在旧羞辱上",
    summary: "先被看低，再原样打回去",
    body: "做法：把当初那句话换个人说出来",
    stage: "chapter",
    importance: 3,
  }).doc;
  const synOnly = store.createCraftDoc(db, {
    kind: "case",
    title: "测试·当众被人踩一脚还要笑着说谢谢",
    summary: "先咽下去，后头再还",
    body: "做法：这一章只受辱，下一章再还",
    stage: "chapter",
    importance: 4,
  }).doc;
  const ranked = await retrieval.selectCraftDocs(db, { stage: "chapter", focus: "打脸", kinds: ["case"], limit: 8 });
  const at = (id: string) => ranked.findIndex((h) => h.doc.id === id);
  assert.ok(at(exact.id) >= 0, "原话命中的条目应在结果里");
  if (at(synOnly.id) >= 0) {
    assert.ok(at(exact.id) < at(synOnly.id), "原话命中应排在同义补位之前");
  }
});

test("MCP 暴露四个知识库工具，并真的能读写", async () => {
  const mcp = await import("../src/mcp/tools.ts");
  const names = mcp.TOOLS.map((t) => t.name);
  for (const n of ["novel_kb_search", "novel_kb_upsert", "novel_craft_search", "novel_craft_add"]) {
    assert.ok(names.includes(n), `缺工具 ${n}`);
  }
  const call = (name: string, args: Record<string, unknown>) => mcp.TOOLS.find((t) => t.name === name)!.handler(args);
  const parse = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

  const add = parse(await call("novel_craft_add", { kind: "methodology", title: "测试·MCP 写法条目", summary: "一句摘要", body: "正文", stage: "chapter", importance: 2 }));
  assert.equal(add.ok, true);

  const up1 = parse(await call("novel_kb_upsert", { projectId: "CP1", kind: "character", name: "MCP 测试角色", summary: "女主的师兄" }));
  assert.equal(up1.action, "created");
  const up2 = parse(await call("novel_kb_upsert", { projectId: "CP1", kind: "character", name: "MCP 测试角色", summary: "改了摘要" }));
  assert.equal(up2.action, "updated", "同名应更新而不是造重复");

  const found = parse(await call("novel_kb_search", { projectId: "CP1", query: "测试角色" }));
  assert.ok(Number(found.count) >= 1);

  const craft = parse(await call("novel_craft_search", { query: "MCP 写法条目", stage: "chapter" }));
  assert.ok(Number(craft.count) >= 1);
});

test.after(() => {
  try {
    db.close();
  } catch {
    /* 忽略 */
  }
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* 忽略 */
    }
  }
});

test("向量：哈希向量单位化，自比余弦为 1，正交为 0", async () => {
  const embed = await import("../src/core/llm/embed.ts");
  const v = embed.hashEmbed("宗门大比当众被逐", 64);
  assert.equal(v.length, 64);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6, `应单位化，实际 ${norm}`);
  assert.ok(Math.abs(embed.cosine(v, v) - 1) < 1e-6);
  assert.equal(embed.cosine([1, 0], [0, 1]), 0);
  assert.deepEqual(embed.hashEmbed("宗门大比当众被逐", 64), v, "同一文本必须得到同一向量");
});

test("语义召回：配向量器后按余弦相似度补候选，并缓存到 craft_vec", async () => {
  const semantic = await import("../src/core/craft/semantic.ts");
  const doc = store.createCraftDoc(db, {
    kind: "case",
    title: "向量测试ZZQ：宗门大比当众被逐出山门",
    summary: "主角被赶出宗门，之后一笔一笔还回去",
    body: "做法：先被逐，再在山门外立威",
    stage: "chapter",
    importance: 4,
  }).doc;
  const prev = process.env.NOVEL_EMBED_MODEL;
  process.env.NOVEL_EMBED_MODEL = "hash:96";
  try {
    const first = await semantic.semanticRows(db, { stage: "chapter", focus: "宗门大比当众被逐出山门" }, 6);
    assert.ok(first.some((h) => h.id === doc.id), "焦点与条目字面接近，应被召回");
    assert.ok(first.every((h) => h.score >= 0.35), "低于阈值的候选不应返回");
    const vec = db.prepare(`SELECT model, dim FROM craft_vec WHERE doc_id = ?`).get(doc.id) as
      | { model: string; dim: number }
      | undefined;
    assert.ok(vec, "向量应落缓存表");
    assert.equal(vec?.model, "hash:96");
    assert.equal(vec?.dim, 96);

    // 文档更新后向量要重算（craft_vec.updated_at 落后于 craft_doc.updated_at）
    store.updateCraftDoc(db, doc.id, { summary: "换成另一句摘要：被赶出宗门之后" });
    const second = await semantic.semanticRows(db, { stage: "chapter", focus: "宗门大比当众被逐出山门" }, 6);
    assert.ok(second.some((h) => h.id === doc.id));
  } finally {
    if (prev === undefined) delete process.env.NOVEL_EMBED_MODEL;
    else process.env.NOVEL_EMBED_MODEL = prev;
  }
  // 没配向量器：整层直接跳过，不报错
  assert.deepEqual(await semantic.semanticRows(db, { stage: "chapter", focus: "宗门大比当众被逐出山门" }, 6), []);
});

test("语义重排：没配模型就放弃，开关能关，schema 只收编号", async () => {
  const rerank = await import("../src/core/craft/rerank.ts");
  const cands = (await retrieval.selectCraftDocs(db, { stage: "chapter", limit: 3 })).slice(0, 3);
  const order = await rerank.rerankCraft(db, { stage: "chapter" }, "宗门大比当众被逐出山门", cands, 3);
  assert.equal(order, null, "测试环境没有模型配置，重排应放弃并保留原顺序");
  assert.equal(rerank.rerankEnabled(), true);
  const prev = process.env.CRAFT_RERANK;
  process.env.CRAFT_RERANK = "off";
  try {
    assert.equal(rerank.rerankEnabled(), false);
    assert.equal(await rerank.rerankCraft(db, { stage: "chapter" }, "宗门大比当众被逐出山门", cands, 3), null);
  } finally {
    if (prev === undefined) delete process.env.CRAFT_RERANK;
    else process.env.CRAFT_RERANK = prev;
  }
  assert.deepEqual(rerank.RerankSchema.parse({ picks: [3, 1] }), { picks: [3, 1] });
  assert.deepEqual(rerank.RerankSchema.parse({}), { picks: [] });
});
