import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-rebalance-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const db = openDb(dbFile);
migrate(db, { quiet: true });
const { getContract, saveContract, validateVolumeContract } = await import("../src/core/outline/contract.ts");
const { rebalanceVolumeNumbers } = await import("../src/core/outline/rebalance.ts");
const now = Date.now();

function newProject(id: string) {
  db.prepare(
    `INSERT INTO project (id, title, status, phase, channel, genre, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, ?, 'writing', 'spine', '男频', '玄幻', 240, 2200, ?, ?)`,
  ).run(id, `书${id}`, now, now);
  for (const [idx, from, to] of [
    [1, 1, 120],
    [2, 121, 240],
  ] as const) {
    db.prepare(
      `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, beats_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
    ).run(`${id}-v${idx}`, id, idx, `第${idx}卷`, from, to, `卷${idx}目标`, now, now);
  }
  saveContract(
    id,
    "book",
    0,
    {
      metrics: [
        { name: "积分", start: 0 },
        { name: "灵魂强度", start: 100 },
      ],
      powerLadder: ["外门", "内门", "内门首席"],
      keyItems: [],
      names: { protagonist: "林晚" },
    } as never,
    [],
    db,
  );
}

function volumeContract(id: string, idx: number, numbers: unknown[], extra: Record<string, unknown> = {}) {
  saveContract(
    id,
    "volume",
    idx,
    { numbers, items: [], ...extra } as never,
    [],
    db,
  );
}

test("重算后卷内收支与跨卷接续同时成立", () => {
  newProject("RB1");
  // 第 1 卷：起点 0，收入 500 → 卷末应为 500（原来写成 900，不平）
  volumeContract("RB1", 1, [{ metric: "积分", start: 0, end: 900, income: [{ chapter: 10, amount: 500 }], spends: [] }]);
  // 第 2 卷：卷初 0（接不上第 1 卷的 500），收入 2000 → 卷末应为 2500
  volumeContract("RB1", 2, [{ metric: "积分", start: 0, end: 1000, income: [{ chapter: 130, amount: 2000 }], spends: [] }]);

  const before1 = validateVolumeContract(getContract("RB1", "volume", 1, db)!.value as never, { idx: 1, fromChapter: 1, toChapter: 120 }, getContract("RB1", "book", 0, db)!.value as never);
  assert.ok(before1.some((e) => e.includes("卷内收支不平")));

  const res = rebalanceVolumeNumbers("RB1", db);
  assert.equal(res.changedVolumes, 2);
  assert.equal(res.metricsAdjusted, 2);

  const v1 = getContract("RB1", "volume", 1, db)!.value as { numbers: { start: number; end: number }[] };
  const v2 = getContract("RB1", "volume", 2, db)!.value as { numbers: { start: number; end: number }[] };
  assert.equal(v1.numbers[0].start, 0);
  assert.equal(v1.numbers[0].end, 500);
  assert.equal(v2.numbers[0].start, 500);
  assert.equal(v2.numbers[0].end, 2500);

  const book = getContract("RB1", "book", 0, db)!.value;
  for (const [idx, from, to] of [
    [1, 1, 120],
    [2, 121, 240],
  ] as const) {
    const errs = validateVolumeContract(
      getContract("RB1", "volume", idx, db)!.value as never,
      { idx, fromChapter: from, toChapter: to },
      book as never,
    );
    assert.deepEqual(errs, []);
  }
});

test("倒计时倒流与阶位倒退会被夹掉", () => {
  newProject("RB2");
  volumeContract(
    "RB2",
    1,
    [{ metric: "积分", start: 0, end: 100, income: [{ chapter: 5, amount: 100 }], spends: [] }],
    { countdown: { start: 10, end: 18 }, rank: { start: "内门", end: "外门" } },
  );
  const res = rebalanceVolumeNumbers("RB2", db);
  assert.equal(res.countdownClamped, 1);
  assert.equal(res.rankClamped, 1);
  const vc = getContract("RB2", "volume", 1, db)!.value as {
    countdown: { start: number; end: number };
    rank: { start: string; end: string };
  };
  assert.equal(vc.countdown.end, 10);
  assert.equal(vc.rank.end, "内门");
});

test("收支章号越界会被夹回本卷", () => {
  newProject("RB3");
  volumeContract("RB3", 1, [
    { metric: "积分", start: 0, end: 100, income: [{ chapter: 999, amount: 100 }], spends: [{ chapter: 0, amount: 0 }] },
  ]);
  const res = rebalanceVolumeNumbers("RB3", db);
  assert.equal(res.chaptersClamped, 2);
  const vc = getContract("RB3", "volume", 1, db)!.value as {
    numbers: { income: { chapter: number }[]; spends: { chapter: number }[] }[];
  };
  assert.equal(vc.numbers[0].income[0].chapter, 120);
  assert.equal(vc.numbers[0].spends[0].chapter, 1);
});

test.after(() => {
  try {
    db.close();
  } catch {
    /* ignore */
  }
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${suffix}`, { force: true });
});
