import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-export-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { openDb } = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const { buildBookFile } = await import("../src/core/export/book.ts");
const { findPdfBrowser } = await import("../src/core/export/pdf.ts");
const { readZip } = await import("../src/core/export/zip.ts");

const db = openDb();
migrate(db);
const now = Date.now();
const P = "PEXPORT";
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '山门外的刀', 'writing', 'body', 100, 2000, ?, ?)`,
).run(P, now, now);
db.prepare(
  `INSERT INTO story_arc (id, project_id, kind, summary, ordinal, created_at)
   VALUES (?, ?, 'blurb', '林霄为了妹妹的药钱，走上一条不能回头的路。', 1, ?)`,
).run("ARC1", P, now);

let seq = 0;
function chapter(idx: number, title: string, paragraphs: string[]) {
  seq += 1;
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'generated', 1, ?, ?)`,
  ).run(`C${seq}`, P, idx, title, paragraphs.join("\n\n"), paragraphs.join("").length, now, now);
}

chapter(1, "药钱", ["粗布衣袖被灰尘染得发黑。", "林霄抬起头，看着那批山药。东西不够。"]);
chapter(2, "管事", ["宗门管事站在石阶上。", "“三日内，凑齐药材的定金。”"]);

test("平台整本 TXT：章节标题 + 空行分段，不带缩进", async () => {
  const file = await buildBookFile(P, "txt-platform", db);
  const text = file.bytes.toString("utf8");
  assert.match(file.filename, /山门外的刀_平台上传稿\.txt$/);
  assert.match(file.contentType, /text\/plain/);
  assert.match(text, /^第1章 药钱\n\n粗布衣袖被灰尘染得发黑。\n\n林霄抬起头，看着那批山药。东西不够。/);
  assert.match(text, /第2章 管事/);
  assert.equal(file.chapters, 2);
});

test("分章 ZIP：说明文件 + 每章一个 txt，文件名补零", async () => {
  const file = await buildBookFile(P, "zip", db);
  const entries = readZip(file.bytes);
  const names = entries.map((e) => e.name);
  assert.equal(names[0], "导出说明.txt");
  assert.deepEqual(names.slice(1), ["第001章 药钱.txt", "第002章 管事.txt"]);
  const ch1 = entries[1].data.toString("utf8");
  assert.match(ch1, /^第1章 药钱\n\n/);
  assert.match(ch1, /东西不够/);
  assert.match(entries[0].data.toString("utf8"), /番茄小说/);
});

test("Word 稿：OOXML 包结构齐全，正文用宋体小四 + 首行缩进", async () => {
  const file = await buildBookFile(P, "docx", db);
  const entries = readZip(file.bytes);
  const names = entries.map((e) => e.name);
  for (const required of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/_rels/document.xml.rels"]) {
    assert.ok(names.includes(required), `缺 ${required}`);
  }
  const doc = entries.find((e) => e.name === "word/document.xml")!.data.toString("utf8");
  assert.match(doc, /第1章 药钱/);
  assert.match(doc, /w:firstLineChars="200"/);
  assert.match(doc, /w:line="360"/);
  assert.match(doc, /w:eastAsia="宋体"/);
  assert.match(doc, /<w:pageBreakBefore\/>/);
  // XML 必须能闭合，不能出现裸的 & <
  assert.ok(!/&(?!(amp|lt|gt|quot|apos);)/.test(doc), "存在未转义的 &");
});

test("EPUB：mimetype 是第一个条目且不压缩，包体自洽", async () => {
  const file = await buildBookFile(P, "epub", db);
  const entries = readZip(file.bytes);
  assert.equal(entries[0].name, "mimetype");
  assert.equal(entries[0].method, 0);
  assert.equal(entries[0].data.toString("utf8"), "application/epub+zip");
  const names = entries.map((e) => e.name);
  assert.ok(names.includes("META-INF/container.xml"));
  assert.ok(names.includes("OEBPS/content.opf"));
  assert.ok(names.includes("OEBPS/nav.xhtml"));
  assert.ok(names.includes("OEBPS/chapter-001.xhtml"));

  const opf = entries.find((e) => e.name === "OEBPS/content.opf")!.data.toString("utf8");
  assert.match(opf, /<dc:title>山门外的刀<\/dc:title>/);
  assert.match(opf, /version="3.0"/);
  assert.match(opf, /<itemref idref="ch001"\/>/);
  const container = entries.find((e) => e.name === "META-INF/container.xml")!.data.toString("utf8");
  assert.match(container, /full-path="OEBPS\/content.opf"/);
  const ch1 = entries.find((e) => e.name === "OEBPS/chapter-001.xhtml")!.data.toString("utf8");
  assert.match(ch1, /<h2>第1章 药钱<\/h2>/);
  assert.match(ch1, /<p>粗布衣袖被灰尘染得发黑。<\/p>/);
});

test("PDF：调用本机浏览器排版成真正的 PDF", async (t) => {
  if (!findPdfBrowser()) {
    t.skip("本机没有 Edge/Chrome，跳过 PDF");
    return;
  }
  const file = await buildBookFile(P, "pdf", db);
  assert.equal(file.bytes.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.ok(file.bytes.length > 2000, `PDF 太小：${file.bytes.length} 字节`);
  assert.match(file.filename, /\.pdf$/);
});

test("没有正文时明确报错，而不是导出空文件", async () => {
  db.prepare(
    `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
     VALUES ('PEMPTY', '空书', 'setup', 'setup', 10, 2000, ?, ?)`,
  ).run(now, now);
  await assert.rejects(() => buildBookFile("PEMPTY", "docx", db), /还没有任何正文/);
});
