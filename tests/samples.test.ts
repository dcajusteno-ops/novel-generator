import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-samples-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const parse = await import("../src/core/samples/parse.ts");
const profileMod = await import("../src/core/samples/profile.ts");
const store = await import("../src/core/samples/store.ts");

const db = openDb(dbFile);
migrate(db, { quiet: true });

/** 造一本小样书：三个副本 + 大结局；标题用「副本名+序号」和短句两种风格 */
function buildSampleText(): string {
  const lines: string[] = [
    "书籍信息",
    "书名：测试快穿之女配不干了",
    "作者：测试作者",
    "章节数：13",
    "【简介】",
    "女配就是为了推动男女主感情，苏九偏不这么干。",
    "【系统：宿主你的任务是改变女配命运啊！】",
    "----------------------------------------",
  ];
  const arcs = [
    { name: "萌宝文里的恶毒女配", from: 1, to: 5 },
    { name: "我在综艺里做团宠", from: 6, to: 9 },
    { name: "掀了海王的鱼塘", from: 10, to: 12 },
  ];
  for (const a of arcs) {
    for (let i = a.from; i <= a.to; i++) {
      const seq = i - a.from + 1;
      lines.push(`第${i}章 ${a.name}${seq}`);
      lines.push(`这是第${i}章的正文。她把话说了一半，门被推开了。`);
    }
  }
  lines.push("第13章 大结局");
  lines.push("全书最后一章，她终于拿回了自己的人生。");
  return lines.join("\n");
}

test("cnNumber 解析中文与阿拉伯章号", () => {
  assert.equal(parse.cnNumber("12"), 12);
  assert.equal(parse.cnNumber("一百二十三"), 123);
  assert.equal(parse.cnNumber("十"), 10);
  assert.equal(parse.cnNumber("两百零五"), 205);
});

test("arcNameOf 去掉序号与「终/番外」尾巴", () => {
  assert.equal(parse.arcNameOf("萌宝文里的恶毒女配12"), "萌宝文里的恶毒女配");
  assert.equal(parse.arcNameOf("我在综艺里做团宠【番外1】"), "我在综艺里做团宠");
  assert.equal(parse.arcNameOf("女主的替死鬼终"), "女主的替死鬼");
  assert.equal(parse.arcNameOf("大结局"), "大结局");
});

test("parseNovelTxt 拆出书名/作者/简介/章节/副本区间", () => {
  const p = parse.parseNovelTxt(buildSampleText());
  assert.equal(p.title, "测试快穿之女配不干了");
  assert.equal(p.author, "测试作者");
  assert.match(p.intro ?? "", /苏九/u);
  assert.equal(p.chapterCount, 13);
  assert.equal(p.arcs[0]!.name, "萌宝文里的恶毒女配");
  assert.deepEqual(
    p.arcs.slice(0, 3).map((a) => [a.from, a.to]),
    [
      [1, 5],
      [6, 9],
      [10, 13],
    ],
  );
  // 大结局并进最后一个副本的区间（它是结尾章，不该被当成新副本）
  assert.equal(p.arcs.at(-1)!.to, 13);
  assert.ok(p.titles.includes("大结局"));
  assert.ok(p.charCount > 0);
});

test("连续短句章名合并成一个「短句组」副本，不切碎结构", () => {
  const lines: string[] = ["书籍信息", "书名：短句组测试", "----------------------------------------"];
  for (let i = 1; i <= 3; i++) lines.push(`第${i}章 萌宝文里的恶毒女配${i}`, "正文。");
  for (const [i, t] of [[4, "侍寝"], [5, "进来帮我擦背"], [6, "迟来的深情比草还轻贱"]] as const) {
    lines.push(`第${i}章 ${t}`, "正文。");
  }
  for (let i = 7; i <= 9; i++) lines.push(`第${i}章 掀了海王的鱼塘${i - 6}`, "正文。");
  const p = parse.parseNovelTxt(lines.join("\n"));
  assert.deepEqual(
    p.arcs.map((a) => [a.name, a.from, a.to]),
    [
      ["萌宝文里的恶毒女配", 1, 3],
      ["短句组（侍寝…）", 4, 6],
      ["掀了海王的鱼塘", 7, 9],
    ],
  );
});

test("sampleDigest 只给结构与标题，不带正文", () => {
  const digest = parse.sampleDigest(parse.parseNovelTxt(buildSampleText()));
  assert.match(digest, /副本结构/u);
  assert.match(digest, /萌宝文里的恶毒女配/u);
  assert.doesNotMatch(digest, /这是第1章的正文/u);
  assert.ok(digest.length <= 5200);
});

test("fallbackProfile 用样本统计出节奏，标题规则可渲染进提示词", () => {
  const p = parse.parseNovelTxt(buildSampleText());
  const profile = profileMod.fallbackProfile(p);
  assert.ok(profile.pacing.chapterChars > 0);
  assert.ok(profile.pacing.arcChaptersMin <= profile.pacing.arcChaptersMax);
  assert.ok(profile.titleExamples.length > 0);
  const block = profileMod.renderStyleProfile(profile, "测试样书");
  assert.match(block, /参考样书画像/u);
  assert.match(block, /不要复刻/u);
  assert.ok(block.length <= 1400);
  assert.match(profileMod.titleRuleText(profile), /通俗易懂/u);
});

test("样书导入/绑定/画像读取全链路（临时库）", () => {
  const now = Date.now();
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, world_digest_v, created_at, updated_at)
     VALUES ('P1', '新书', '女频', '快穿', '', 'setup', 'setup', 40, 2300, 0, ?, ?)`,
  ).run(now, now);

  const sample = store.importSampleFromText(buildSampleText(), { genre: "快穿" }, db);
  assert.equal(sample.title, "测试快穿之女配不干了");
  assert.equal(store.listSamples(db).length, 1);
  assert.equal(store.sampleProfile(sample.id, db), null);

  store.bindSampleToProject("P1", sample.id, db);
  const bound = store.projectStyleSample("P1", db);
  assert.ok(bound);
  assert.equal(bound!.sample.id, sample.id);
  // 画像还没提炼时用兜底画像，保证注入永远有东西
  assert.match(bound!.profile.angle, /视角/u);
  assert.match(store.styleBlockForProject("P1", db), /参考样书画像/u);

  store.bindSampleToProject("P1", null, db);
  assert.equal(store.projectStyleSample("P1", db), null);
  assert.equal(store.styleBlockForProject("P1", db), "");
});

test("没有绑定样书的项目：标题规则退回通用版、不注入画像", () => {
  const rules = store.titleRulesForProject("NO_SUCH", db);
  assert.match(rules, /通俗易懂/u);
  assert.equal(store.styleBlockForProject("NO_SUCH", db), "");
});
