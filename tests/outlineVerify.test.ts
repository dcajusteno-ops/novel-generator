import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-verify-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { verifyOutline } = await import("../src/core/outline/verify.ts");

const db = openDb(dbFile);
migrate(db, { quiet: true });

test.after(() => {
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${suffix}`, { force: true });
});

const now = Date.now();

function newProject(id: string, title: string, target: number) {
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, ?, '男频', '玄幻', '', 'writing', 'spine', ?, 2200, ?, ?)`,
  ).run(id, title, target, now, now);
}

test("空项目：没有总纲时不算错，三层计数都是 0", () => {
  newProject("VE0", "空书", 30);
  const v = verifyOutline("VE0", db);
  assert.deepEqual(v.book, []);
  assert.equal(v.summary.volumes, 0);
  assert.equal(v.summary.chapters, 0);
  assert.equal(v.summary.ok, true);
});

test("三层一起跑：总纲结构问题 + 卷纲偏差 + 章纲硬伤各自归位", () => {
  newProject("VE1", "核验书", 30);

  // 总纲：两卷首尾相接、覆盖 1..30（这一段本身合法）
  db.prepare(
    `INSERT INTO book_outline (project_id, logline, theme, ending, acts_json, status, created_at, updated_at)
     VALUES ('VE1', '被逐者记账', '复仇与代价', '仇人伏法', ?, 'draft', ?, ?)`,
  ).run(JSON.stringify([{ name: "第一幕", summary: "被逐" }, { name: "第二幕", summary: "反攻" }, { name: "第三幕", summary: "收束" }]), now, now);

  const vol = (id: string, idx: number, from: number, to: number) => {
    db.prepare(
      `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
       VALUES (?, 'VE1', ?, ?, ?, ?, '往前推', ?, ?)`,
    ).run(id, idx, `第${idx}卷`, from, to, now, now);
  };
  vol("VV1", 1, 1, 15);
  vol("VV2", 2, 16, 30);

  db.prepare(
    `INSERT INTO book_outline_detail (project_id, detail_json, created_at, updated_at) VALUES ('VE1', ?, ?, ?)`,
  ).run(
    JSON.stringify({
      subplots: [{ name: "复仇线", setup: "家破", payoff: "仇人伏法", volumes: [1, 2] }],
      turningPoints: [{ volumeIdx: 2, event: "拍卖会上仇人买走关键法器", impact: "从挨打转为主动" }],
      powerProgression: [],
      pacingPlan: [],
    }),
    now,
    now,
  );

  // 伏笔：第 3 章埋、第 25 章到期
  db.prepare(
    `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, created_at, updated_at)
     VALUES ('VF1', 'VE1', '断剑纹路', '断剑纹路', 3, 25, 'small', 'planned', ?, ?)`,
  ).run(now, now);

  // 两卷卷纲都空着伏笔操作 → 两卷各报一条
  const vout = (idx: number, from: number, to: number) => {
    db.prepare(
      `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, escalation, cast_json, foreshadow_ops_json, ending_state, status, created_at, updated_at)
       VALUES ('VE1', ?, '往前推', '与仇人对峙', ?, '翻盘', '敌人变强', '[]', '[]', '站稳', 'draft', ?, ?)`,
    ).run(
      idx,
      JSON.stringify([
        { title: `第${idx}卷第一拍`, summary: "开局", chapterHint: from },
        { title: `第${idx}卷第二拍`, summary: "推进", chapterHint: Math.floor((from + to) / 2) },
        { title: `第${idx}卷第三拍`, summary: "收束", chapterHint: to },
      ]),
      now,
      now,
    );
  };
  vout(1, 1, 15);
  vout(2, 16, 30);

  // 章纲：第 3 章该 plant 却漏了 → 硬伤；第 5 章与节拍无关 → 待留意
  const chap = (id: string, idx: number, goal: string) => {
    db.prepare(
      `INSERT INTO outline_chapter (id, project_id, chapter_idx, goal, conflict, hook_text, scenes_json, foreshadow_ops_json, word_budget, status, source, created_at, updated_at)
       VALUES (?, 'VE1', ?, ?, '有人拦路', '章末断章', '[]', '[]', 2200, 'planned', 'derived', ?, ?)`,
    ).run(id, idx, goal, now, now);
  };
  chap("VC3", 3, "闭关修炼提升实力");
  chap("VC5", 5, "去集市买苹果");

  const v = verifyOutline("VE1", db);
  assert.equal(v.summary.volumes, 2);
  assert.ok(v.summary.volumeWarn >= 1, `volumeWarn=${v.summary.volumeWarn}`);
  assert.equal(v.summary.chapters, 2);
  assert.equal(v.summary.chapterError, 1, "第 3 章漏 plant 应算硬伤");
  assert.equal(v.summary.ok, false, "有硬伤时整体不算 ok");
  const ch3 = v.chapters.chapters.find((c) => c.chapterIdx === 3)!;
  assert.ok(ch3.issues.some((i) => /断剑纹路/.test(i.message)));
  const ch5 = v.chapters.chapters.find((c) => c.chapterIdx === 5)!;
  assert.equal(ch5.ok, true, "节拍对不上只是提醒，不阻断");
});
