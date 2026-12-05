import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-finale-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const finales = await import("../src/core/chapters/finale.ts");
const { evaluateGates } = await import("../src/core/quality/gates.ts");
const { computeMetrics } = await import("../src/core/quality/metrics.ts");

const db = openDb(dbFile);
migrate(db, { quiet: true });

const now = Date.now();
db.prepare(
  `INSERT INTO project (id, title, channel, genre, sub_genre, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES ('F1', '收官测试书', '女频', '快穿', '', 'writing', 'body', 20, 2300, ?, ?)`,
).run(now, now);

test("没有大结局章时 finaleIdxs 为空、finaleState 没有区间", () => {
  assert.deepEqual(finales.finaleIdxs("F1", db), []);
  const st = finales.finaleState("F1", db);
  assert.equal(st.idxs.length, 0);
  assert.equal(st.first, null);
  assert.equal(st.written, false);
});

test("writeFinaleOutlines 从目标章数后一章开始排，并打上大结局标记", () => {
  const idxs = finales.writeFinaleOutlines(
    "F1",
    {
      needed: true,
      reason: "终点世界坐标还没解释，主线悬着",
      chapters: [
        { goal: "大结局·七片苏醒：七片灵魂印记同时共鸣", scenes: ["病房", "系统核心"], cast: [], conflict: "系统反扑", infoGain: "印记共鸣", hookText: "门开一半", mustHit: ["摧毁系统核心"], continuityAnchor: "" },
        { goal: "大结局·回家：林晚回到现实病房", scenes: ["病房"], cast: [], conflict: "最后一次选择", infoGain: "回到现实", hookText: "灯灭了", mustHit: ["回到现实"], continuityAnchor: "" },
      ],
    },
    db,
  );
  assert.deepEqual(idxs, [21, 22]);

  const rows = db
    .prepare(`SELECT chapter_idx, is_finale, hook_type, goal FROM outline_chapter WHERE project_id = 'F1' ORDER BY chapter_idx`)
    .all() as unknown as { chapter_idx: number; is_finale: number; hook_type: string; goal: string }[];
  assert.equal(rows.length, 2);
  assert.equal(rows[0].chapter_idx, 21);
  assert.equal(rows[0].is_finale, 1);
  assert.equal(rows[0].hook_type, "收官");
  assert.match(rows[1].goal, /^大结局·/);

  const st = finales.finaleState("F1", db);
  assert.deepEqual(st.idxs, [21, 22]);
  assert.equal(st.first, 21);
  assert.equal(st.written, false);
});

test("正文还没写时重排大结局章纲：替换旧方案、不重复追加", () => {
  const idxs = finales.writeFinaleOutlines(
    "F1",
    {
      needed: true,
      reason: "重排一次",
      chapters: [
        { goal: "大结局·改过的收尾", scenes: ["病房"], cast: [], conflict: "", infoGain: "", hookText: "", mustHit: [], continuityAnchor: "" },
        { goal: "大结局·真正的最后一章", scenes: ["街道"], cast: [], conflict: "", infoGain: "", hookText: "", mustHit: [], continuityAnchor: "" },
      ],
    },
    db,
  );
  assert.deepEqual(idxs, [21, 22]);
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM outline_chapter WHERE project_id = 'F1'`).get() as unknown as { n: number }).n;
  assert.equal(n, 2);
  const goal = (db.prepare(`SELECT goal FROM outline_chapter WHERE project_id = 'F1' AND chapter_idx = 21`).get() as unknown as { goal: string }).goal;
  assert.equal(goal, "大结局·改过的收尾");
});

test("只有最后一章大结局算「收束章」", () => {
  assert.equal(finales.isLastFinale("F1", 20, db), false);
  assert.equal(finales.isLastFinale("F1", 21, db), false);
  assert.equal(finales.isLastFinale("F1", 22, db), true);
  assert.equal(finales.finaleRange("F1", db)?.to, 22);
});

test("markProjectDone 把项目状态标成 done", () => {
  finales.markProjectDone("F1", db);
  const st = (db.prepare(`SELECT status FROM project WHERE id = 'F1'`).get() as unknown as { status: string }).status;
  assert.equal(st, "done");
});

test("大结局最后一章跳过章末断章门禁，普通章照旧判平收", () => {
  const text =
    "林晚把笔记本收进抽屉，关了灯。窗外的城市安静下来，这一夜和过去许多个夜晚没有什么不同，" +
    "睡一觉就好了。她把被子拉到肩上，闭上眼睛。";
  const metrics = computeMetrics(text);
  const plain = evaluateGates(metrics, { intensity: "standard" });
  const plainHook = plain.find((g) => g.key === "hook");
  assert.ok(plainHook, "hook 门禁应该存在");
  assert.equal(plainHook.status, "fail");

  const finale = evaluateGates(metrics, { intensity: "standard", outline: { finale: true } });
  const finaleHook = finale.find((g) => g.key === "hook");
  assert.ok(finaleHook);
  assert.equal(finaleHook.status, "skipped");
});
