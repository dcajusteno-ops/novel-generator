import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-align-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const align = await import("../src/core/outline/align.ts");
const { registerOutlineForeshadows } = await import("../src/core/outline/foreshadowSync.ts");
const { validateVolumeAgainstBook, alignmentForProject } = align;

const db = openDb(dbFile);
migrate(db, { quiet: true });

const now = Date.now();
db.prepare(
  `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES ('AP1', '对齐测试书', '男频', '玄幻', '', 'writing', 'spine', 30, 2200, ?, ?)`,
).run(now, now);

db.prepare(
  `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
   VALUES ('AV1', 'AP1', 1, '第一卷', 1, 15, '立住身份', ?, ?)`,
).run(now, now);
db.prepare(
  `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
   VALUES ('AV2', 'AP1', 2, '第二卷', 16, 30, '反攻', ?, ?)`,
).run(now, now);

db.prepare(
  `INSERT INTO book_outline_detail (project_id, detail_json, created_at, updated_at) VALUES (?, ?, ?, ?)`,
).run(
  "AP1",
  JSON.stringify({
    subplots: [{ name: "复仇线", setup: "家破", payoff: "仇人伏法", volumes: [1, 2] }],
    turningPoints: [{ volumeIdx: 2, event: "主角在拍卖会撞见仇人买走关键法器", impact: "从挨打转为主动反攻" }],
  }),
  now,
  now,
);

// 第 1 卷卷纲：有支线、没有伏笔操作
db.prepare(
  `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, escalation, cast_json, foreshadow_ops_json, ending_state, status, created_at, updated_at)
   VALUES ('AP1', 1, '立住身份', '被逐出家族', ?, '当众立威', '对手变强', '[]', '[]', '站稳脚跟', 'draft', ?, ?)`,
).run(
  JSON.stringify([
    { title: "被赶出门", summary: "主角被逐出家族", chapterHint: 1 },
    { title: "第一次反杀", summary: "打脸表兄", chapterHint: 6 },
    { title: "家族求他回去", summary: "位置反转", chapterHint: 14 },
  ]),
  now,
  now,
);
db.prepare(
  `INSERT INTO volume_outline_detail (project_id, volume_idx, detail_json, created_at, updated_at) VALUES ('AP1', 1, ?, ?, ?)`,
).run(
  JSON.stringify({
    subplotThreads: [{ name: "复仇线", action: "plant" }],
    resourcePlan: { numbers: [{ metric: "积分", start: 0, end: 500 }] },
  }),
  now,
  now,
);

// 第 2 卷卷纲：节拍完全没提拍卖会，没有支线，没有伏笔回收
db.prepare(
  `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, escalation, cast_json, foreshadow_ops_json, ending_state, status, created_at, updated_at)
   VALUES ('AP1', 2, '反攻', '与仇人对峙', ?, '击败仇人', '仇人拉拢盟友', '[]', '[]', '掌握主动', 'draft', ?, ?)`,
).run(
  JSON.stringify([
    { title: "闭关修炼", summary: "主角闭关提升修为", chapterHint: 17 },
    { title: "招募帮手", summary: "找到两个盟友", chapterHint: 22 },
    { title: "正面对峙", summary: "与仇人当面交锋", chapterHint: 29 },
  ]),
  now,
  now,
);
db.prepare(
  `INSERT INTO volume_outline_detail (project_id, volume_idx, detail_json, created_at, updated_at) VALUES ('AP1', 2, ?, ?, ?)`,
).run(
  JSON.stringify({
    subplotThreads: [],
    resourcePlan: { numbers: [{ metric: "积分", start: 300, end: 900 }] },
  }),
  now,
  now,
);

// 伏笔：第 3 章埋、第 25 章到期
db.prepare(
  `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, created_at, updated_at)
   VALUES ('AF1', 'AP1', '断剑纹路', '断剑纹路', 3, 25, 'small', 'planned', ?, ?)`,
).run(now, now);

// 卷契约：第 1 卷 0→500，第 2 卷 300→900（接不上）
const insertContract = (refIdx: number, start: number, end: number) => {
  db.prepare(
    `INSERT INTO outline_contract (id, project_id, scope, ref_idx, contract_json, status, errors_json, created_at, updated_at)
     VALUES (?, 'AP1', 'volume', ?, ?, 'ok', '[]', ?, ?)`,
  ).run(`AC${refIdx}`, refIdx, JSON.stringify({ numbers: [{ metric: "积分", start, end }] }), now, now);
};
insertContract(1, 0, 500);
insertContract(2, 300, 900);

test("第 1 卷：支线接住了，但漏了按总纲要埋的伏笔", () => {
  const a = validateVolumeAgainstBook("AP1", 1);
  assert.equal(a.volumeIdx, 1);
  assert.ok(a.checked >= 2, `checked=${a.checked}`);
  assert.equal(a.issues.filter((i) => i.code === "subplot").length, 0);
  const fs = a.issues.filter((i) => i.code === "foreshadow");
  assert.equal(fs.length, 1);
  assert.match(fs[0].message, /第 3 章埋下/);
});

test("第 2 卷：转折点、支线、伏笔回收、数值接续都能查出来", () => {
  const a = validateVolumeAgainstBook("AP1", 2);
  const codes = a.issues.map((i) => i.code);
  assert.ok(codes.includes("turning-point"));
  assert.ok(codes.includes("subplot"));
  assert.ok(codes.includes("foreshadow"));
  assert.ok(codes.includes("metric-continuity"));
  const metric = a.issues.find((i) => i.code === "metric-continuity")!;
  assert.match(metric.message, /500/);
  assert.match(metric.message, /300/);
  const fs = a.issues.find((i) => i.code === "foreshadow")!;
  assert.match(fs.message, /第 25 章到期/);
  assert.ok(a.issues.every((i) => i.level === "warn"), "对齐偏差默认只是 warn，不阻断");
});

test("还没写卷纲、卷号不存在时给出明确提示", () => {
  db.prepare(
    `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
     VALUES ('AV3', 'AP1', 3, '第三卷', 31, 45, '收束', ?, ?)`,
  ).run(now, now);
  const empty = validateVolumeAgainstBook("AP1", 3);
  assert.equal(empty.issues.length, 1);
  assert.match(empty.issues[0].message, /还没有卷纲/);

  const missing = validateVolumeAgainstBook("AP1", 9);
  assert.equal(missing.issues[0].code, "no-volume");
  assert.equal(missing.issues[0].level, "error");
});

test("整本对齐汇总统计有偏差的卷数", () => {
  const all = alignmentForProject("AP1");
  assert.equal(all.summary.volumes, 3);
  assert.ok(all.summary.warn >= 2, `warn=${all.summary.warn}`);
  assert.equal(all.volumes.length, 3);
});

test.after(() => {
  try {
    db.close();
  } catch {}
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {}
  }
});

test("重新生成时把已知偏差整理成问题清单（最多 8 条，跳过「还没有卷纲」）", async () => {
  const { formatPriorIssues } = await import("../src/core/outline/generate.ts");
  const raw = [
    { level: "warn", message: "第 3 卷还没有卷纲，无法与总纲对齐" },
    { level: "error", message: "全书大纲里没有第 9 卷" },
    { level: "info", message: "这条不算问题" },
    ...Array.from({ length: 9 }, (_, i) => ({ level: "warn", message: `偏差 ${i + 1}` })),
  ];
  const out = formatPriorIssues(raw);
  assert.equal(out.length, 8);
  assert.ok(!out.some((m) => m.includes("还没有卷纲")), "「还没有卷纲」不该当问题喂给模型");
  assert.ok(!out.includes("这条不算问题"));
  assert.equal(out[0], "全书大纲里没有第 9 卷", "error 排在前面时保留原顺序");
});

test("章纲对齐：该埋的伏笔没 plant 报 error，节拍对不上报 warn", async () => {
  const { chapterAlignmentIssues } = await import("../src/core/outline/align.ts");
  const foreshadows = [
    { key: "豁免阶的献祭要求", plant_chapter: 15, due_chapter: null },
    { key: "债主联盟的存在", plant_chapter: 3, due_chapter: 11 },
  ];
  const beats = [{ from: 1, to: 15, text: "林晚在医院取证反击，揭穿丈夫伪造病历｜拿到离婚协议" }];
  const items = [
    {
      chapterIdx: 3,
      goal: "林晚装病拿到病历复印件",
      conflict: "丈夫把病历锁进保险柜",
      scenes: ["病房", "保险柜"],
      foreshadowOps: [],
    },
    {
      chapterIdx: 7,
      goal: "林晚去超市买了三斤苹果，回家煮了一锅糖水",
      conflict: "弟弟说糖水太甜",
      scenes: ["超市", "厨房"],
      foreshadowOps: [],
    },
    {
      chapterIdx: 15,
      goal: "医院取证反击，丈夫承认伪造病历",
      conflict: "董事会站在丈夫一边",
      scenes: ["医院", "董事会"],
      foreshadowOps: [{ key: "豁免阶的献祭要求", action: "plant" }],
    },
  ];
  const out = chapterAlignmentIssues(items, { foreshadows, beats });
  const at3 = out.filter((i) => i.chapterIdx === 3);
  assert.ok(
    at3.some((i) => i.code === "foreshadow" && i.level === "error" && i.message.includes("债主联盟的存在")),
    "第 3 章漏了 plant 应报 error",
  );
  assert.ok(
    at3.every((i) => !i.message.includes("豁免阶")),
    "第 15 章要埋的伏笔不该在第 3 章报错",
  );
  const at15 = out.filter((i) => i.chapterIdx === 15);
  assert.ok(
    at15.every((i) => !(i.code === "foreshadow" && i.message.includes("豁免阶"))),
    "已经写了 plant 就不该再报",
  );
  const at7 = out.filter((i) => i.chapterIdx === 7);
  assert.ok(
    at7.some((i) => i.code === "turning-point" && i.level === "warn"),
    "第 7 章（买苹果）跟本卷节拍完全不搭时给 warn",
  );
});

test("章纲落库后可整体对齐检查：开篇写的章也会被查", async () => {
  // 复用 AP1：第 1 卷 1–15 章，伏笔「断剑纹路」计划第 3 章埋、第 25 章收
  const insertChapter = (idx: number, source: string, goal: string, conflict: string, ops: unknown[]) => {
    db.prepare(
      `INSERT INTO outline_chapter (id, project_id, chapter_idx, volume_idx, source, goal, conflict, scenes_json, foreshadow_ops_json, created_at, updated_at)
       VALUES (?, 'AP1', ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
    ).run(`AO${idx}`, idx, idx <= 15 ? 1 : 2, source, goal, conflict, JSON.stringify(ops), now, now);
  };
  insertChapter(1, "opening", "主角被赶出家门", "家族当众除名", []);
  insertChapter(3, "planned", "主角第一次反杀表兄", "表兄上门挑衅", []);
  insertChapter(5, "planned", "主角去集市买苹果", "苹果涨价", []);

  const report = align.chaptersAlignmentForProject("AP1", db);
  assert.equal(report.summary.chapters, 3);
  assert.equal(report.summary.error, 1, "只有第 3 章漏了计划中的 plant 才算硬伤");
  const third = report.chapters.find((c) => c.chapterIdx === 3)!;
  assert.ok(third.issues.some((i) => i.level === "error" && i.message.includes("断剑纹路") && i.message.includes("第 3 章埋下")));
  const fifth = report.chapters.find((c) => c.chapterIdx === 5)!;
  assert.ok(fifth.issues.some((i) => i.level === "warn" && i.message.includes("节拍")), "买苹果这章该提醒节拍对不上");
  assert.ok(fifth.ok, "节拍对不上只是 warn，不算硬伤");
  const first = report.chapters.find((c) => c.chapterIdx === 1)!;
  assert.equal(first.issues.length, 0, "第 1 章没有对应伏笔计划，不该报错");
});

test("章纲里 plant 的 key 会自动登记进伏笔计划，不再互相报假偏差", async () => {
  const pid = "KBB1";
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, '补登记测试', '男频', '玄幻', '', 'writing', 'spine', 30, 2200, ?, ?)`,
  ).run(pid, now, now);
  db.prepare(
    `INSERT INTO outline_chapter (id, project_id, chapter_idx, volume_idx, source, goal, conflict, scenes_json, foreshadow_ops_json, created_at, updated_at)
     VALUES (?, ?, 4, 1, 'planned', '主角在暗格里发现半张地图', '被守卫盯上', '[]', ?, ?, ?)`,
  ).run("KBB1O4", pid, JSON.stringify([{ key: "半张地图", action: "plant" }]), now, now);

  const first = registerOutlineForeshadows(pid, db);
  assert.equal(first.created, 1);
  const row = db.prepare(`SELECT key, plant_chapter, due_chapter FROM foreshadow WHERE project_id = ?`).get(pid) as
    | { key: string; plant_chapter: number; due_chapter: number | null }
    | undefined;
  assert.equal(row?.key, "半张地图");
  assert.equal(row?.plant_chapter, 4);
  assert.equal(row?.due_chapter, null);

  // 幂等：再跑一次不重复建
  assert.equal(registerOutlineForeshadows(pid, db).created, 0);
  // 登记之后，这章不会因为「计划里有、章纲没 plant」被报错
  const report = align.chaptersAlignmentForProject(pid, db);
  assert.equal(report.summary.error, 0);
});

test("已经写出正文的章节不再要求新版卷纲重复 plant，缺的伏笔操作能算出来补给模型", () => {
  // WK1：第 1 章已写出正文，第 5 章还没写
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES ('WK1', '已写三章的书', '女频', '快穿', '', 'writing', 'body', 30, 2200, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
     VALUES ('WKV1', 'WK1', 1, '第一卷', 1, 15, '站稳', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, escalation, cast_json, foreshadow_ops_json, ending_state, status, created_at, updated_at)
     VALUES ('WK1', 1, '站稳', '被夺身份', ?, '夺回身份', '对手升级', '[]', '[]', '拿回名字', 'draft', ?, ?)`,
  ).run(
    JSON.stringify([{ title: "被夺身份", summary: "原主身份被占", chapterHint: 1 },
                    { title: "查线索", summary: "发现账本", chapterHint: 6 },
                    { title: "夺回身份", summary: "当众揭穿", chapterHint: 14 }]),
    now,
    now,
  );
  // 第 1 章有正文（word_count > 0），第 5 章没有
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
     VALUES ('WKCH1', 'WK1', 1, '第一章', '正文', 2100, 'generated', 'manual', 1, ?, ?)`,
  ).run(now, now);
  const addFs = (id: string, key: string, plant: number) => {
    db.prepare(
      `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, created_at, updated_at)
       VALUES (?, 'WK1', ?, ?, ?, NULL, 'small', 'planted', ?, ?)`,
    ).run(id, key, key, plant, now, now);
  };
  addFs("WF1", "旧手机", 1);
  addFs("WF2", "债主联盟的存在", 5);

  // 1) 已写章节的伏笔不算偏差
  const report = align.validateVolumeAgainstBook("WK1", 1, db);
  assert.equal(
    report.issues.some((i) => i.message.includes("旧手机")),
    false,
    "第 1 章已写出正文，不该再要求卷纲去 plant",
  );
  assert.equal(
    report.issues.some((i) => i.message.includes("债主联盟的存在")),
    true,
    "第 5 章还没写，仍应要求 plant",
  );

  // 2) 需要补的伏笔操作能列出来（供生成后程序化补写）
  const required = align.requiredForeshadowOps("WK1", 1, db);
  assert.deepEqual(
    required.map((r) => `${r.action}:${r.key}@${r.chapter}`),
    ["plant:债主联盟的存在@5"],
  );

  // 3) 补上之后不再报偏差
  db.prepare(`UPDATE volume_outline SET foreshadow_ops_json = ? WHERE project_id = 'WK1' AND volume_idx = 1`).run(
    JSON.stringify([{ key: "债主联盟的存在", action: "plant" }]),
  );
  const after = align.validateVolumeAgainstBook("WK1", 1, db);
  assert.equal(after.issues.some((i) => i.code === "foreshadow"), false);
});
