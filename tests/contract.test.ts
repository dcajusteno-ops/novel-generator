import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-contract-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { volumeContractBlockers } = await import("../src/core/outline/contract.ts");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PK";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '契约闸测试', 'writing', 'spine', 20, 2000, ?, ?)`,
).run(P, t, t);
db.prepare(
  `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, created_at, updated_at)
   VALUES ('V1', ?, 1, '第一卷', 1, 15, '', ?, ?)`,
).run(P, t, t);
const put = (idx: number, status: string, errors: string[]) =>
  db
    .prepare(
      `INSERT INTO outline_contract (id, project_id, scope, ref_idx, contract_json, status, errors_json, created_at, updated_at)
       VALUES (?, ?, 'volume', ?, '{}', ?, ?, ?, ?)`,
    )
    .run(`K${idx}-${status}`, P, idx, status, JSON.stringify(errors), t, t);

put(1, "error", ["「积分」卷内收支不平：1200 + 1700 - 5400 ≠ -1700", "卷纲阶位从 正余 退到 负分"]);

test("覆盖到有错的卷时返回 blocker 与错误列表", () => {
  const blockers = volumeContractBlockers(P, 4, 8, db);
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].volumeIdx, 1);
  assert.equal(blockers[0].errors.length, 2);
  assert.match(blockers[0].errors[0], /收支不平/);
});

test("区间不覆盖该卷时不拦", () => {
  assert.deepEqual(volumeContractBlockers(P, 16, 20, db), []);
});

test("契约状态为 ok 时不拦", () => {
  db.prepare(`UPDATE outline_contract SET status = 'ok', errors_json = '[]' WHERE project_id = ? AND scope = 'volume' AND ref_idx = 1`).run(P);
  assert.deepEqual(volumeContractBlockers(P, 1, 8, db), []);
});

test.after(() => {
  try {
    fs.rmSync(dbFile, { force: true });
  } catch {
    /* ignore */
  }
});

test("倒计时按名字比对：不同倒计时不互相比较，同名增加才要求重置说明", async () => {
  const { validateChapterContracts } = await import("../src/core/outline/contract.ts");
  const base = {
    book: null,
    volume: null,
    volumeRange: { fromChapter: 1, toChapter: 30 },
  } as never;
  const prev = {
    numbersAfter: [],
    itemsAfter: [],
    rankAfter: null,
    timeLeftAfter: [{ what: "联盟第二名快穿者介入倒计时", at: "24:00" }],
    taskProgress: [],
    chapterIdx: 3,
    goal: "",
    scenes: [],
    conflict: "",
    infoGain: "",
    mustHit: [],
  } as never;
  // 第 7 章换成「隐藏任务」倒计时 72 小时：不是同一个计时器，不该报
  const other = validateChapterContracts(
    [
      {
        numbersAfter: [],
        itemsAfter: [],
        rankAfter: null,
        timeLeftAfter: [{ what: "隐藏任务倒计时", at: "72:00" }],
        taskProgress: [],
        chapterIdx: 7,
        goal: "林晚接到隐藏任务",
        scenes: [],
        conflict: "",
        infoGain: "",
        mustHit: [],
      } as never,
    ],
    { ...(base as object), prev } as never,
  );
  assert.deepEqual(other, []);

  // 同一个倒计时从 24:00 涨到 72:00，且正文没写重置 → 报错
  const same = validateChapterContracts(
    [
      {
        numbersAfter: [],
        itemsAfter: [],
        rankAfter: null,
        timeLeftAfter: [{ what: "联盟第二名快穿者介入倒计时", at: "72:00" }],
        taskProgress: [],
        chapterIdx: 4,
        goal: "林晚继续查档案",
        scenes: [],
        conflict: "",
        infoGain: "",
        mustHit: [],
      } as never,
    ],
    { ...(base as object), prev } as never,
  );
  assert.equal(same.length, 1);
  assert.match(same[0], /倒计时「联盟第二名快穿者介入倒计时」从 24:00 增加到 72:00/);
});
