import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const dbFile = path.join(os.tmpdir(), `novel-staleitem-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { auditFacts } = await import("../src/core/continuity/factAudit.ts");
const { persistState } = await import("../src/core/state/state.ts");
const { pruneItemsAtChapter } = await import("../src/core/state/itemHistory.ts");

const db = openDb();
migrate(db);
const t = Date.now();
const P = "PSTALE";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '残影物品测试', 'writing', 'body', 200, 2200, ?, ?)`,
).run(P, t, t);

const PAD = "训练室的灯灭了，他把外套搭在椅背上，继续盯着屏幕上的水杯。".repeat(6);
const ITEM = "三张奖金分配表打印件";

function chapter(idx: number, content: string) {
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 400, 'generated', 1, ?, ?)`,
  ).run(`C${idx}`, P, idx, `第${idx}章`, content, t, t);
  return content;
}

const bodies: Record<number, string> = {
  122: chapter(122, "他拉开抽屉，把三张纸放进去，推上，锁舌咔一声。" + PAD),
  123: chapter(123, "他一夜没睡，天亮了继续写复盘笔记。" + PAD),
  124: chapter(124, "听证会延期到下周，补材料的清单又长了一截。" + PAD),
  125: chapter(125, "十二点整，训练室的灯灭了一半，林晚把备份盘插进机子。" + PAD),
};

function stateAt(idx: number, items: { name: string; status: string; holder?: string }[]) {
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET
       state_json = excluded.state_json, text_hash = excluded.text_hash`,
  ).run(
    `C${idx}`,
    P,
    idx,
    JSON.stringify({ numbers: [], items, threads: [], facts: [] }),
    createHash("sha1").update(bodies[idx]!).digest("hex"),
    t,
  );
}

// 第 122 章丢了，第 125 章的历史残影还写着 held（旧版本正文里她确实拿着）
stateAt(122, [{ name: ITEM, status: "lost", holder: "经理" }]);
db.prepare(
  `INSERT INTO story_fact (id, project_id, kind, key, value_json, chapter_idx, locked, source, created_at, updated_at)
   VALUES ('F1', ?, 'item', ?, ?, 125, 1, 'state', ?, ?)`,
).run(
  P,
  ITEM,
  JSON.stringify({
    history: [
      { chapter: 122, status: "lost", holder: "经理" },
      { chapter: 125, status: "held", holder: "林晚" },
    ],
    firstChapter: 122,
    lastChapter: 125,
    lastStatus: "held",
  }),
  t,
  t,
);

const itemIssue = () =>
  auditFacts(P, db, { from: 122, to: 125 }).find(
    (i) => i.type === "物品" && i.description.includes("打印件"),
  );

test("125 章没有状态卡时，story_fact 里的旧持有记录不再报物品复活", () => {
  assert.equal(itemIssue(), undefined, "没有当前状态卡佐证的持有记录是残影，不该报");
});

test("重写后重新落卡：先清掉本章旧记录，再按新正文登记", () => {
  persistState(P, 125, { numbers: [], items: [], threads: [], facts: [] } as never, bodies[125]!, db);
  const row = db
    .prepare(`SELECT value_json FROM story_fact WHERE project_id = ? AND kind = 'item' AND key = ?`)
    .get(P, ITEM) as unknown as { value_json: string };
  const value = JSON.parse(row.value_json) as {
    history: { chapter: number; status: string }[];
    firstChapter: number;
    lastChapter: number;
  };
  assert.equal(value.history.filter((h) => h.chapter === 125).length, 0, "新正文没这物品，125 的记录应被清掉");
  assert.deepEqual(
    value.history.map((h) => h.chapter),
    [122],
    "只剩 122 的 lost",
  );
  assert.equal(value.firstChapter, 122);
  assert.equal(value.lastChapter, 122);
  assert.equal(itemIssue(), undefined, "残影清掉后冲突消失");
});

test("125 章正文真的又持有时，仍能按新状态卡报出复得", () => {
  // 正文没写找回 → 应是真冲突，不能被残影清理误伤
  persistState(
    P,
    125,
    {
      numbers: [],
      items: [{ name: ITEM, status: "held", holder: "林晚" }],
      threads: [],
      facts: [],
    } as never,
    bodies[125]!,
    db,
  );
  const hit = itemIssue();
  assert.ok(hit, "正文里真的持有，应报物品复活");
  assert.deepEqual(hit!.chapters, [122, 125]);
  // 只留一条 125 记录，不重复堆积
  const row = db
    .prepare(`SELECT value_json FROM story_fact WHERE project_id = ? AND kind = 'item' AND key = ?`)
    .get(P, ITEM) as unknown as { value_json: string };
  const value = JSON.parse(row.value_json) as { history: { chapter: number }[] };
  assert.equal(value.history.filter((h) => h.chapter === 125).length, 1);
});

test("删掉某章状态卡时（派生刷新/结算回滚）同步清掉该章物品记录", () => {
  pruneItemsAtChapter(P, 125, db);
  const row = db
    .prepare(`SELECT value_json FROM story_fact WHERE project_id = ? AND kind = 'item' AND key = ?`)
    .get(P, ITEM) as unknown as { value_json: string };
  const value = JSON.parse(row.value_json) as { history: { chapter: number }[]; lastStatus: string };
  assert.equal(value.history.filter((h) => h.chapter === 125).length, 0);
  assert.equal(value.lastStatus, "lost");
});

test("正文写了重新打印/拷贝，物品从 lost 回到 held 算合法复得，不再报冲突", () => {
  // 第 125 章真实改稿结尾：打印件丢了以后又重新打印了一份
  const retold = "她点开备份盘，找到那三张奖金分配表的源文件，先拷进自己U盘，再点打印。三张，一份不少。这次她自己收进内袋。" + PAD;
  bodies[125] = retold;
  db.prepare(`UPDATE chapter SET content = ? WHERE id = 'C125'`).run(retold);
  persistState(
    P,
    125,
    {
      numbers: [],
      items: [{ name: ITEM, status: "held", holder: "林晚" }],
      threads: [],
      facts: [],
    } as never,
    retold,
    db,
  );
  assert.equal(itemIssue(), undefined, "重印/拷贝出来的复得不该再报物品复活");
});

test("正文确实没写复得手段，物品消失后又出现在手里，仍然要报", () => {
  const noRecovery = "她换了身衣服，出门买了杯豆浆，回来的时候天已经黑了。" + PAD;
  bodies[125] = noRecovery;
  db.prepare(`UPDATE chapter SET content = ? WHERE id = 'C125'`).run(noRecovery);
  persistState(
    P,
    125,
    {
      numbers: [],
      items: [{ name: ITEM, status: "held", holder: "林晚" }],
      threads: [],
      facts: [],
    } as never,
    noRecovery,
    db,
  );
  assert.ok(itemIssue(), "没有复得手段的凭空持有仍应报出来");
});
