import assert from "node:assert/strict";
import { test, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-quick-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { openDb } = await import("../src/core/db/driver.ts");
const quick = await import("../src/core/quick/pipeline.ts");
const briefRepo = await import("../src/core/db/repos/brief.ts");

test.after(() => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(dbFile + suffix);
    } catch {
      /* ignore */
    }
  }
});

test("一键开书的参数归一：缺题材报错，其余给默认值并夹紧范围", () => {
  assert.throws(() => quick.normalizeQuickOptions({ channel: "女频" }), /先选一个题材/);

  const a = quick.normalizeQuickOptions({ channel: "女频", genre: "快穿" });
  assert.equal(a.channel, "女频");
  assert.equal(a.targetChapters, 8);
  assert.equal(a.chapterWords, 2200);
  assert.equal(a.chapters, 3);

  const b = quick.normalizeQuickOptions({
    channel: "男频" as never,
    genre: " 玄幻 ",
    chapters: 99,
    targetChapters: 1,
    chapterWords: 99,
    idea: "  一句  话  点子  ",
  });
  assert.equal(b.channel, "男频");
  assert.equal(b.genre, "玄幻");
  assert.equal(b.targetChapters, 4, "全书章数下限 4");
  assert.equal(b.chapters, 4, "先写章数不能超过全书章数");
  assert.equal(b.chapterWords, 2200 - 1000, "每章字数夹到下限 1200");
  assert.equal(b.idea, "一句 话 点子");
});

test("一键开书建项目：立项直接落成可生成的确认态", () => {
  const db = openDb();
  ensureMigrated();
  const opts = quick.normalizeQuickOptions({
    channel: "女频",
    genre: "快穿",
    chapters: 3,
    targetChapters: 12,
    chapterWords: 2400,
  });
  const project = quick.createQuickProject(opts, db);

  assert.equal(project.channel, "女频");
  assert.equal(project.genre, "快穿");
  assert.equal(project.target_chapters, 12);
  assert.equal(project.chapter_words, 2400);

  const row = briefRepo.ensureBrief(project.id, db);
  const data = briefRepo.toBriefData(row);
  assert.equal(data.status, "confirmed");
  assert.equal(data.channel, "女频");
  assert.equal(data.genre, "快穿");
  assert.equal(data.targetChapters, 12);
  assert.equal(data.chapterWords, 2400);
  assert.deepEqual(briefRepo.briefMissing(data), [], "确认后不该还有缺项，否则总览生成会被拦");
  assert.ok(data.freeText.length > 0, "点子为空时也要有默认描述");
  assert.ok(data.hookPreference.length > 0);
  assert.ok(data.protagonistSeed.archetype);
  assert.ok(data.gfPreference.type);

  // 同一句话点子的项目也能再开一本（不同 id），不互相覆盖
  const second = quick.createQuickProject(opts, db);
  assert.notEqual(second.id, project.id);
});
