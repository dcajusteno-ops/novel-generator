import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const dbFile = path.join(os.tmpdir(), `novel-patch-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { applyPatches, restoreChapters, evidenceIntroducedByPatch } = await import("../src/core/audit/patch.ts");

const db = openDb();
migrate(db);
const now = Date.now();
const P = "P1";

db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '测试书', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, now, now);

function seed(idx: number, content: string, status = "generated") {
  const id = `C${idx}`;
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, P, idx, `第${idx}章`, content, content.length, status, now, now);
  return id;
}

// 重复句用于验证「多次出现拒收」，钥匙行是唯一锚点
const filler = `她走进城门，天色已暗。`.repeat(20);
const base1 = `${filler}钥匙·甲：他的账户里还剩一万积分。钥匙·乙：玉佩已经碎了，不能再挡灾。${filler}`;
const base2 = `${filler}关键句：安神铃还在她手里，别乱动。${filler}`;
seed(1, base1);
seed(2, base2);

function contentOf(idx: number): string {
  return (db.prepare(`SELECT content FROM chapter WHERE project_id=? AND chapter_idx=?`).get(P, idx) as { content: string })
    .content;
}

test("唯一匹配：应用补丁并写版本，状态置 needs_review", () => {
  const res = applyPatches(P, [{ chapter: 1, find: "钥匙·甲：他的账户里还剩一万积分", replace: "钥匙·甲：他的账户里还剩两千积分" }], db, {
    note: "test",
  });
  assert.equal(res.applied.length, 1);
  assert.equal(res.rejected.length, 0);
  const row = db.prepare(`SELECT content, status, current_version FROM chapter WHERE project_id=? AND chapter_idx=1`).get(P) as {
    content: string;
    status: string;
    current_version: number;
  };
  assert.ok(row.content.includes("两千积分"));
  assert.equal(row.status, "needs_review");
  assert.equal(row.current_version, 2);
  assert.equal(res.versionIds.length, 1);
  const v = db.prepare(`SELECT source, note FROM chapter_version WHERE id=?`).get(res.versionIds[0]) as {
    source: string;
    note: string;
  };
  assert.equal(v.source, "repair");
  assert.equal(v.note, "test");
});

test("重复出现 / 找不到 / 原文为空：拒收，不改正文", () => {
  const before = contentOf(2);
  const res = applyPatches(
    P,
    [
      { chapter: 2, find: "她走进城门", replace: "她走进南门" }, // 出现 20 次
      { chapter: 2, find: "这句话不存在于正文", replace: "替换" },
      { chapter: 2, find: "安神铃还在她手里", replace: "安神铃还在她手里" }, // 无变化
    ],
    db,
  );
  assert.equal(res.applied.length, 0);
  assert.equal(res.rejected.length, 3);
  assert.equal(contentOf(2), before);
});

test("一组补丁里有坏补丁：整组拒收，不写半套", () => {
  const before = contentOf(2);
  const res = applyPatches(
    P,
    [
      { chapter: 2, find: "关键句：安神铃还在她手里", replace: "关键句：安神铃已经碎了" },
      { chapter: 2, find: "不存在的句子啊啊啊", replace: "x" },
    ],
    db,
  );
  assert.equal(res.applied.length, 0);
  assert.equal(contentOf(2), before);
});

test("跨章补丁：按位置倒序替换，两章都生效", () => {
  const res = applyPatches(
    P,
    [
      { chapter: 1, find: "钥匙·乙：玉佩已经碎了", replace: "钥匙·乙：玉佩完好无损" },
      { chapter: 2, find: "关键句：安神铃还在她手里", replace: "关键句：安神铃已经碎了" },
    ],
    db,
  );
  assert.equal(res.applied.length, 2, JSON.stringify(res.rejected));
  assert.ok(contentOf(1).includes("玉佩完好无损"));
  assert.ok(contentOf(2).includes("安神铃已经碎了"));
});

test("restoreChapters 回滚正文、状态与版本记录", () => {
  const before = db
    .prepare(`SELECT content, status, current_version FROM chapter WHERE project_id=? AND chapter_idx=2`)
    .get(P) as { content: string; status: string; current_version: number };
  const res = applyPatches(P, [{ chapter: 2, find: "关键句：安神铃已经碎了", replace: "关键句：安神铃仍完好" }], db);
  assert.equal(res.applied.length, 1);
  restoreChapters(P, res, db);
  const row = db
    .prepare(`SELECT content, status, current_version FROM chapter WHERE project_id=? AND chapter_idx=2`)
    .get(P) as { content: string; status: string; current_version: number };
  assert.equal(row.content, before.content);
  assert.equal(row.status, before.status);
  assert.equal(row.current_version, before.current_version);
  for (const id of res.versionIds) {
    const v = db.prepare(`SELECT id FROM chapter_version WHERE id=?`).get(id);
    assert.equal(v, undefined);
  }
});

test("evidenceIntroducedByPatch：引文只在补丁后出现才算新矛盾", () => {
  const res = applyPatches(P, [{ chapter: 1, find: "还剩两千积分", replace: "还剩九万积分" }], db);
  assert.equal(res.applied.length, 1);
  const issue = { evidence: [{ chapter: 1, quote: "九万积分" }] } as never;
  assert.equal(evidenceIntroducedByPatch(res, issue), true);
  restoreChapters(P, res, db);
});

// 面板行被重复写了两遍时：all=true 要一起替换，不传 all 仍然拒收
seed(3, `${"她低头看了一眼楼道，声控灯灭了一半。".repeat(14)}\n\n当前积分：500。\n\n${"楼道尽头有人在咳嗽。".repeat(10)}\n\n当前积分：500。\n\n她没说话。`);

test("all=true：同一句在章内出现多次时全部替换", () => {
  const res = applyPatches(
    P,
    [
      { chapter: 3, find: "当前积分：500。", replace: "当前积分：-100。", all: true },
      { chapter: 3, find: "当前积分：500。", replace: "当前积分：-100。", all: true },
    ],
    db,
  );
  assert.equal(res.rejected.length, 0);
  assert.equal(res.applied.length, 2);
  const content = contentOf(3);
  assert.ok(!content.includes("当前积分：500。"));
  assert.equal(content.split("当前积分：-100。").length - 1, 2);
  restoreChapters(P, res, db);
  assert.equal(contentOf(3).split("当前积分：500。").length - 1, 2);
});

test("不传 all：重复句仍然拒收（避免误改别处）", () => {
  const res = applyPatches(P, [{ chapter: 3, find: "当前积分：500。", replace: "当前积分：-100。" }], db);
  assert.equal(res.applied.length, 0);
  assert.equal(res.rejected.length, 1);
  assert.match(res.rejected[0].reason, /多次/);
});

test.after(() => {
  db.close();
  try {
    fs.unlinkSync(dbFile);
  } catch {
    /* ignore */
  }
});
