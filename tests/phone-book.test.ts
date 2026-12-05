import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-phone-book-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { buildPhoneBook, contentHash, parsePhoneBook, serializePhoneBook, PHONE_BOOK_FORMAT } = await import(
  "../src/core/phone/book.ts"
);
const { planPull } = await import("../src/core/phone/diff.ts");
const { normalizeTarget, isAllowedHost } = await import("../src/core/phone/client.ts");
import type { PhoneBook } from "../src/core/phone/book.ts";

const db = openDb();
migrate(db);
const P = "PPHONE";
const t = Date.now();
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '同步测试书', 'writing', 'body', 100, 2000, ?, ?)`,
).run(P, t, t);
const A = "甲".repeat(500);
const B = "乙".repeat(500);
db.prepare(
  `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
   VALUES ('PC1', ?, 1, '第一章', ?, 500, 'generated', 1, ?, ?)`,
).run(P, A, t, t);
db.prepare(
  `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
   VALUES ('PC2', ?, 2, '第二章', ?, 500, 'generated', 1, ?, ?)`,
).run(P, B, t, t);
db.prepare(
  `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
   VALUES ('PC3', ?, 3, '空章', '', 0, 'draft', 1, ?, ?)`,
).run(P, t, t);

function bookOf(chapters: { idx: number; content: string; baseHash?: string | null; title?: string }[]): PhoneBook {
  return {
    format: PHONE_BOOK_FORMAT,
    version: 1,
    bookId: P,
    title: "同步测试书",
    syncedAt: t,
    lastRead: null,
    chapters: chapters.map((c) => ({
      chapterIdx: c.idx,
      title: c.title ?? `第${c.idx}章`,
      content: c.content,
      baseHash: c.baseHash === undefined ? contentHash(c.content) : c.baseHash,
      updatedAt: t,
    })),
  };
}

test("buildPhoneBook：只含有正文的章节，并带正确 baseHash", () => {
  const book = buildPhoneBook(P, db);
  assert.equal(book.chapters.length, 2);
  assert.deepEqual(
    book.chapters.map((c) => c.chapterIdx),
    [1, 2],
  );
  assert.equal(book.chapters[0].baseHash, contentHash(A));
  assert.equal(book.lastRead, null);
  assert.ok(book.title.length > 0);
});

test("parsePhoneBook：合法书通过，坏格式/坏版本/重复章号被拒", () => {
  const good = bookOf([{ idx: 1, content: A }]);
  assert.equal(parsePhoneBook(serializePhoneBook(good)).chapters.length, 1);
  assert.throws(() => parsePhoneBook({ ...good, format: "other" }), /不是阅读器书文件/);
  assert.throws(() => parsePhoneBook({ ...good, version: 99 }), /不受支持/);
  assert.throws(
    () => parsePhoneBook({ ...good, chapters: [good.chapters[0], good.chapters[0]] }),
    /重复/,
  );
});

test("planPull：两边一致 → synced", () => {
  const plan = planPull(P, parsePhoneBook(bookOf([{ idx: 1, content: A }])), db);
  assert.equal(plan.rows[0].status, "synced");
  assert.equal(plan.safeChapters.length, 0);
});

test("planPull：手机没改、电脑改过 → pc-only", () => {
  db.prepare(`UPDATE chapter SET content = ?, word_count = 500 WHERE id = 'PC1'`).run("丙".repeat(500));
  // 手机还是旧的 A，baseHash 也是 A，说明手机没动过
  const plan = planPull(P, parsePhoneBook(bookOf([{ idx: 1, content: A }])), db);
  assert.equal(plan.rows[0].status, "pc-only");
  assert.equal(plan.safeChapters.length, 0);
  db.prepare(`UPDATE chapter SET content = ? WHERE id = 'PC1'`).run(A);
});

test("planPull：只有手机改过 → phone-only 且默认勾选", () => {
  const edited = "丁".repeat(520);
  const plan = planPull(P, parsePhoneBook(bookOf([{ idx: 1, content: edited, baseHash: contentHash(A) }])), db);
  assert.equal(plan.rows[0].status, "phone-only");
  assert.deepEqual(plan.safeChapters, [1]);
  assert.equal(plan.rows[0].phoneWords, 520);
  assert.equal(plan.rows[0].pcWords, 500);
});

test("planPull：两边都改过 / 缺 baseHash → conflict", () => {
  const edited = "戊".repeat(520);
  const both = planPull(
    P,
    parsePhoneBook(bookOf([{ idx: 1, content: edited, baseHash: contentHash("己".repeat(10)) }])),
    db,
  );
  assert.equal(both.rows[0].status, "conflict");

  const noBase = planPull(P, parsePhoneBook(bookOf([{ idx: 1, content: edited, baseHash: null }])), db);
  assert.equal(noBase.rows[0].status, "conflict");
});

test("planPull：手机上有 PC 没有的章 → phone-new，不默认勾选", () => {
  const plan = planPull(P, parsePhoneBook(bookOf([{ idx: 9, content: "庚".repeat(300) }])), db);
  assert.equal(plan.rows[0].status, "phone-new");
  assert.equal(plan.rows[0].pcHash, null);
  assert.equal(plan.safeChapters.length, 0);
});

test("normalizeTarget / isAllowedHost：只允许内网地址与 4 位 PIN", () => {
  assert.deepEqual(normalizeTarget("http://192.168.1.8:8765/", "1234"), {
    host: "192.168.1.8",
    port: 8765,
    pin: "1234",
  });
  assert.deepEqual(normalizeTarget("10.0.0.2", "0000", 9000), { host: "10.0.0.2", port: 9000, pin: "0000" });
  assert.equal(isAllowedHost("localhost"), true);
  assert.equal(isAllowedHost("192.168.0.12"), true);
  assert.equal(isAllowedHost("172.20.1.5"), true);
  assert.equal(isAllowedHost("8.8.8.8"), false);
  assert.equal(isAllowedHost("example.com"), false);
  assert.throws(() => normalizeTarget("8.8.8.8", "1234"), /局域网/);
  assert.throws(() => normalizeTarget("192.168.1.8", "12a4"), /PIN/);
});
