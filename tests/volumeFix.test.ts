import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-vfix-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { applyVolumeFix, applyVolumeFixForOne, detectVolumeDeviations, safeRebase, syncDetailFromContract } = await import(
  "../src/core/outline/volumeFix.ts"
);

test("差得太多但整卷能平移时，用平移而不是硬改起点", async () => {
  // 上一卷卷末 0，本卷 -100 → 650（增量 750）：直接改起点会丢增量，平移 100 更合理
  assert.equal(safeRebase(0, -100, 650), 100);
  // 增量只有 5 却要平移 70：挪不动，拒绝
  assert.equal(safeRebase(90, 20, 25), null);
});

const db = openDb(dbFile);
migrate(db, { quiet: true });

test.after(() => {
  db.close();
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${s}`, { force: true });
});

const now = Date.now();

db.prepare(
  `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES ('VF1', '测试书', '男频', '玄幻', '', 'writing', 'spine', 30, 2200, ?, ?)`,
).run(now, now);

for (const [idx, from, to] of [
  [1, 1, 15],
  [2, 16, 30],
]) {
  db.prepare(
    `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
     VALUES (?, 'VF1', ?, ?, ?, ?, '目标', ?, ?)`,
  ).run(`VF1V${idx}`, idx, `第${idx}卷`, from, to, now, now);
}

// 第 1 卷已有卷纲 + 卷末 500；第 2 卷有卷纲但缺 plant、卷初写成 300、缺支线
db.prepare(
  `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, cast_json, foreshadow_ops_json, ending_state, created_at, updated_at)
   VALUES ('VF1', 1, '夺回产业', '对手设局', '[]', '当众翻盘', '[]', '[]', '拿回控制权', ?, ?)`,
).run(now, now);
db.prepare(
  `INSERT INTO volume_outline (project_id, volume_idx, goal, core_conflict, beats_json, climax, cast_json, foreshadow_ops_json, ending_state, created_at, updated_at)
   VALUES ('VF1', 2, '追查联盟', '线索中断', '[]', '抓到内应', '[]', '[]', '联盟浮出水面', ?, ?)`,
).run(now, now);
db.prepare(
  `INSERT INTO volume_outline_detail (project_id, volume_idx, detail_json, created_at, updated_at)
   VALUES ('VF1', 2, ?, ?, ?)`,
).run(JSON.stringify({ subplotThreads: [], resourcePlan: { numbers: [{ metric: "积分", start: 480, end: 900 }, { metric: "灵魂强度", start: 20, end: 60 }] } }), now, now);
db.prepare(
  `INSERT INTO outline_contract (id, project_id, scope, ref_idx, contract_json, status, created_at, updated_at)
   VALUES ('VF1C1', 'VF1', 'volume', 1, ?, 'ok', ?, ?)`,
).run(
  JSON.stringify({
    numbers: [
      { metric: "积分", start: 0, end: 500 },
      { metric: "灵魂强度", start: 95, end: 90 },
    ],
  }),
  now,
  now,
);
db.prepare(
  `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, created_at, updated_at)
   VALUES ('VF1F1', 'VF1', '断剑纹路', '断剑上的纹路', 18, NULL, ?, ?)`,
).run(now, now);
db.prepare(
  `INSERT INTO book_outline_detail (project_id, detail_json, created_at, updated_at) VALUES ('VF1', ?, ?, ?)`,
).run(JSON.stringify({ subplots: [{ name: "复仇线", volumes: [2] }] }), now, now);

test("一键检测：把偏差按「可自动修 / 需重新生成」分开", () => {
  const report = detectVolumeDeviations("VF1", db);
  assert.equal(report.summary.volumes, 2);
  assert.ok(report.summary.dirty >= 1);
  assert.ok(report.summary.fixableIssues >= 2, `fixable=${report.summary.fixableIssues}`);
  // 灵魂强度 90 → 20 差太多，检测里要能标成「不敢修」
  assert.equal(report.summary.skippedIssues, 1);
  // 「还没有卷纲」这类提示不算偏差
  assert.ok(report.volumes.every((v) => !v.issues.some((i) => i.message.includes("还没有卷纲"))));
  for (const v of report.volumes) {
    // 细分成三类：现在能修 / 差太多不敢修 / 只能重新生成
    assert.equal(v.fixable + v.skipped + v.regenerate, v.issues.length);
  }
});

test("一键修复：补伏笔操作、对齐卷初数值、补登记支线", () => {
  const res = applyVolumeFix("VF1", db);
  assert.ok(res.opsAdded >= 1, `opsAdded=${res.opsAdded}`);
  assert.equal(res.numbersAligned, 1);
  assert.equal(res.numbersSkipped, 1);
  assert.equal(res.threadsAdded, 1);
  assert.ok(res.fixed >= 1);

  const ops = JSON.parse(
    (db.prepare(`SELECT foreshadow_ops_json AS j FROM volume_outline WHERE project_id='VF1' AND volume_idx=2`).get() as { j: string }).j,
  ) as { key: string; action: string }[];
  assert.ok(ops.some((o) => o.action === "plant" && o.key.includes("断剑")));

  const detail = JSON.parse(
    (db.prepare(`SELECT detail_json AS j FROM volume_outline_detail WHERE project_id='VF1' AND volume_idx=2`).get() as { j: string }).j,
  ) as { subplotThreads: { name: string }[]; resourcePlan: { numbers: { metric: string; start: number }[] } };
  assert.equal(detail.resourcePlan.numbers[0].start, 500);
  // 差太多（90 → 20）的不动，避免把上一卷可能的错值往后传
  assert.equal(detail.resourcePlan.numbers[1].start, 20);
  assert.ok(detail.subplotThreads.some((t) => t.name.includes("复仇线")));
});

test("再跑一次是幂等的", () => {
  const res = applyVolumeFix("VF1", db);
  assert.equal(res.opsAdded, 0);
  assert.equal(res.numbersAligned, 0);
  assert.equal(res.numbersSkipped, 1);
  assert.equal(res.fixed, 0);
  assert.equal(res.threadsAdded, 0);
});

test("forceNumbers 会无视保护规则强行对齐", () => {
  const before = JSON.parse(
    (db.prepare(`SELECT detail_json AS j FROM volume_outline_detail WHERE project_id='VF1' AND volume_idx=2`).get() as { j: string }).j,
  ) as { resourcePlan: { numbers: { metric: string; start: number }[] } };
  const soul = before.resourcePlan.numbers.find((n) => n.metric === "灵魂强度")!;
  assert.equal(soul.start, 20);
  const res = applyVolumeFix("VF1", db, { forceNumbers: true });
  assert.equal(res.numbersSkipped, 0);
  const after = JSON.parse(
    (db.prepare(`SELECT detail_json AS j FROM volume_outline_detail WHERE project_id='VF1' AND volume_idx=2`).get() as { j: string }).j,
  ) as { resourcePlan: { numbers: { metric: string; start: number }[] } };
  assert.equal(after.resourcePlan.numbers.find((n) => n.metric === "灵魂强度")!.start, 90);
});

test("单卷版本返回本卷改动", () => {
  const one = applyVolumeFixForOne("VF1", 2, db);
  assert.ok(Array.isArray(one.fixes));
  assert.equal(one.alignment.volumeIdx, 2);
});

test("卷详情按契约回写：契约已对齐时，详情里的旧数值不再让对齐检查报假断层", () => {
  db.prepare(
    `INSERT OR REPLACE INTO outline_contract (id, project_id, scope, ref_idx, contract_json, status, created_at, updated_at)
     VALUES ('VF1C2', 'VF1', 'volume', 2, ?, 'ok', ?, ?)`,
  ).run(
    JSON.stringify({
      numbers: [
        { metric: "积分", start: 500, end: 1300 },
        { metric: "灵魂强度", start: 90, end: 93 },
      ],
    }),
    now,
    now,
  );
  // 详情停在旧值：积分 300 → 900（与契约的 500 起头对不上）
  db.prepare(`UPDATE volume_outline_detail SET detail_json = ? WHERE project_id = 'VF1' AND volume_idx = 2`).run(
    JSON.stringify({ subplotThreads: [], resourcePlan: { numbers: [{ metric: "积分", start: 300, end: 900 }] } }),
  );
  const synced = syncDetailFromContract("VF1", db);
  assert.ok(synced.synced >= 1, `synced=${synced.synced}`);
  const detail = JSON.parse(
    (db.prepare(`SELECT detail_json AS j FROM volume_outline_detail WHERE project_id='VF1' AND volume_idx=2`).get() as { j: string }).j,
  ) as { resourcePlan: { numbers: { metric: string; start: number; end: number }[] } };
  assert.equal(detail.resourcePlan.numbers[0].start, 500);
  assert.equal(detail.resourcePlan.numbers[0].end, 1300);
  // 再跑一次没有可同步的
  assert.equal(syncDetailFromContract("VF1", db).synced, 0);
});
