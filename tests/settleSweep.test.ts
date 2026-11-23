import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";

const dbFile = path.join(os.tmpdir(), `novel-sweep-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const db = openDb(dbFile);
migrate(db, { quiet: true });
const { directNumberSweep } = await import("../src/core/chapters/settle.ts");
const now = Date.now();
const pad3 = "她想起上辈子的事。".repeat(60);

function seedChapter(id: string, content: string) {
  db.prepare(
    `INSERT INTO project (id, title, status, phase, channel, genre, target_chapters, chapter_words, created_at, updated_at)
     VALUES (?, ?, 'writing', 'body', '女频', '快穿', 500, 2200, ?, ?)`,
  ).run(id, `书${id}`, now, now);
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
     VALUES (?, ?, 2, '第二章', ?, ?, 'generated', 'gen', 1, ?, ?)`,
  ).run(`${id}-c2`, id, content, content.length, now, now);
}

test("同一章里两处「当前积分：-100」会被一次全改成 500", () => {
  const pad1 = "她想起上辈子的事。".repeat(60);
  seedChapter(
    "SW1",
    [
      pad1,
      "林晚盯着系统面板。",
      "【任务1：让周砚亲口承认推你下楼。当前积分：-100。原主怨气值：75%。】",
      "她没回话。",
      "【查明了柜子里少了什么。当前积分：-100。任务倒计时：89天22小时。】",
    ].join("\n"),
  );
  const res = directNumberSweep("SW1", 2, [{ kind: "contract", message: "积分：章纲写 500，正文为 -100" }], db);
  assert.equal(res.applied, 2);
  const row = db.prepare("SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = 2").get("SW1") as { content: string };
  assert.equal((row.content.match(/-100/g) ?? []).length, 0);
  assert.equal((row.content.match(/当前积分：500/g) ?? []).length, 2);
  // 怨气值、倒计时不受影响
  assert.match(row.content, /原主怨气值：75%/);
  assert.match(row.content, /任务倒计时：89天22小时/);
});

test("整行不唯一时不猜位置，宁可不改", () => {
  const pad2 = "她想起上辈子的事。".repeat(60);
  seedChapter(
    "SW2",
    [pad2, "【当前积分：-100。】", "中间一句剧情。", "【当前积分：-100。】"].join("\n"),
  );
  const res = directNumberSweep("SW2", 2, [{ kind: "contract", message: "积分：章纲写 500，正文为 -100" }], db);
  assert.equal(res.applied, 0);
  const row = db.prepare("SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = 2").get("SW2") as { content: string };
  assert.equal((row.content.match(/-100/g) ?? []).length, 2);
});

test.after(() => {
  try {
    db.close();
  } catch {
    /* ignore */
  }
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbFile}${suffix}`, { force: true });
});

test("算术内部矛盾：收支句写 91、余额句写 87，一次直改成 91", async () => {
  seedChapter("SW3", [pad3, "【原主怨气消散度：87%。】", "本章结算完成后，怨气消散度达到 91%。"].join("\n"));
  const r = await directNumberSweep("SW3", 2, [
    { kind: "contract", message: "数值算术：怨气消散度：第 3 章的收支写 91，但同一章另有余额句写 87，两者不一致。" },
  ], db);
  assert.equal(r.applied, 1);
  const content = (db.prepare("SELECT content FROM chapter WHERE project_id=? AND chapter_idx=2").get("SW3") as { content: string }).content;
  assert.ok(content.includes("怨气消散度：91%"));
  assert.ok(!content.includes("怨气消散度：87%"));
});
