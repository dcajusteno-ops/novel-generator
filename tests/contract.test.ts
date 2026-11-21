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
