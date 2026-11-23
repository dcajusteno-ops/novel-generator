import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-bridge-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const bridge = await import("../src/core/outline/bridge.ts");
const { validateVolumeAgainstBook, validateVolumeCandidate } = await import("../src/core/outline/align.ts");

const db = openDb(dbFile);
migrate(db, { quiet: true });

test.after(() => {
  db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${suffix}`, { force: true });
});

const now = Date.now();

function project(id: string, genre: string) {
  db.prepare(
    `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, '衔接书', '女频', ?, '', 'writing', 'spine', 60, 2200, ?, ?)`,
  ).run(id, genre, now, now);
  const vol = (idx: number, from: number, to: number) => {
    db.prepare(
      `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '推进', ?, ?)`,
    ).run(`${id}-v${idx}`, id, idx, `第${idx}卷`, from, to, now, now);
  };
  vol(1, 1, 15);
  vol(2, 16, 30);
  // 第 1 卷卷纲：卷末状态 + 留给下一卷的钩子 + 在场人物 + 未收伏笔
  db.prepare(
    `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, escalation, cast_json, foreshadow_ops_json, ending_state, status, created_at, updated_at)
     VALUES (?, 1, '拿下第一单', '与对手抢委托', ?, '当街翻盘', '对手更狠', ?, ?, '她在雨里攥着半张契约', 'draft', ?, ?)`,
  ).run(
    id,
    JSON.stringify([
      { title: "接委托", summary: "接下第一单", chapterHint: 1 },
      { title: "被截胡", summary: "对手抢走线索", chapterHint: 9 },
    ]),
    JSON.stringify(["林晚", "陈道平"]),
    JSON.stringify([{ key: "半张契约", action: "plant" }]),
    now,
    now,
  );
  db.prepare(
    `INSERT INTO volume_outline_detail (project_id, volume_idx, detail_json, created_at, updated_at) VALUES (?, 1, ?, ?, ?)`,
  ).run(id, JSON.stringify({ handoffToNext: "契约背面写着下一个世界的坐标" }), now, now);
  db.prepare(
    `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, created_at, updated_at)
     VALUES (?, ?, '半张契约', '半张契约', 9, NULL, 'small', 'planned', ?, ?)`,
  ).run(`${id}-f1`, id, now, now);
}

test("第一卷没有上一卷：bridge 文本为空，也不报衔接问题", () => {
  project("BR1", "快穿");
  assert.equal(bridge.renderVolumeBridge("BR1", 1, db), "");
  const r = bridge.bridgeIssues("BR1", 1, db, { text: "随便写", ops: [] });
  assert.equal(r.issues.length, 0);
});

test("衔接文本：把上一卷的卷末状态、钩子、未收伏笔、在场人物都交出来", () => {
  project("BR2", "快穿");
  const text = bridge.renderVolumeBridge("BR2", 2, db);
  assert.match(text, /上一卷怎么收的/);
  assert.match(text, /她在雨里攥着半张契约/);
  assert.match(text, /契约背面写着下一个世界的坐标/);
  assert.match(text, /半张契约/);
  assert.match(text, /林晚/);
  assert.match(text, /换世界型/);
});

test("快穿换卷没交代原主/任务/遗留 → 报衔接警告；交代了就通过", () => {
  project("BR3", "快穿");
  const weak = bridge.bridgeIssues("BR3", 2, db, {
    text: "继续打脸对手，赢下第二单",
    opening: "她走进新公司",
    ops: [{ key: "半张契约", action: "advance" }],
    cast: ["林晚", "陈道平"],
  });
  assert.ok(weak.issues.some((i) => i.code === "bridge" && /换世界型/.test(i.message)));
  assert.ok(weak.issues.some((i) => /她在雨里攥着半张契约|没有承接/.test(i.message)));

  const strong = bridge.bridgeIssues("BR3", 2, db, {
    text: "她是这一世的原主，系统派下任务：替原主讨回被吞掉的遗产；上个世界剩下的半张契约还在她手里",
    opening: "她醒来时成了另一具身体的原主，系统提示本轮任务，积分与半张契约一并带过来了",
    ops: [{ key: "半张契约", action: "payoff" }],
    cast: ["林晚", "陈道平"],
  });
  assert.equal(strong.issues.filter((i) => /换世界型/.test(i.message)).length, 0);
});

test("卷纲对齐会带上衔接问题，衔接良好时新增检查项但不出偏差", () => {
  project("BR4", "玄幻");
  const cand = (goal: string, beat: string) => ({
    goal,
    coreConflict: "与对手抢单",
    beats: [
      { title: "开局", summary: beat, chapterHint: 16 },
      { title: "加压", summary: "对手加码", chapterHint: 20 },
      { title: "收束", summary: "翻盘", chapterHint: 30 },
    ],
    climax: "当街翻盘",
    foreshadowOps: [],
    cast: ["林晚"],
    detail: {},
  });
  const before = validateVolumeCandidate("BR4", 2, cand("继续打脸对手赢下第二单", "她走进新公司直接开打"), db);
  assert.ok(before.issues.some((i) => i.code === "bridge"), "没接住上一卷应当有 bridge 提醒");

  const issues = bridge.bridgeIssues("BR4", 2, db, {
    text: "承接雨里那半张契约，契约背面写着下一个世界的坐标；她攥着它继续往前",
    opening: "雨里攥着半张契约的她抬起头，契约背面浮出坐标",
    ops: [{ key: "半张契约", action: "advance" }],
    cast: ["林晚", "陈道平"],
  });
  assert.equal(issues.issues.length, 0);
  assert.ok(issues.checked > 0);
});
