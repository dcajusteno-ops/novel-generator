import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { loadProjectBundle } from "./index.ts";
import { buildZip } from "./zip.ts";
import { buildDocx, type DocxPara } from "./docx.ts";
import { buildEpub } from "./epub.ts";
import { buildPrintHtml, htmlToPdf } from "./pdf.ts";

/**
 * 成书导出：平台 TXT / 分章 ZIP / Word / PDF / EPUB。
 * 前三种只拼文本和包，PDF 要借本机浏览器打印，所以是异步的。
 */
export type BookFormat = "txt-platform" | "zip" | "docx" | "pdf" | "epub";

export const BOOK_FORMATS: BookFormat[] = ["txt-platform", "zip", "docx", "pdf", "epub"];

export function isBookFormat(v: string): v is BookFormat {
  return (BOOK_FORMATS as string[]).includes(v);
}

export interface BookFile {
  format: BookFormat;
  filename: string;
  contentType: string;
  bytes: Buffer;
  chapters: number;
  chars: number;
}

interface BookChapter {
  idx: number;
  title: string;
  heading: string;
  paragraphs: string[];
  words: number;
}

interface BookData {
  title: string;
  intro: string;
  chapters: BookChapter[];
  words: number;
}

const FORMAT_META: Record<BookFormat, { suffix: string; ext: string; type: string }> = {
  "txt-platform": { suffix: "平台上传稿", ext: "txt", type: "text/plain; charset=utf-8" },
  zip: { suffix: "分章TXT", ext: "zip", type: "application/zip" },
  docx: { suffix: "投稿稿", ext: "docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  pdf: { suffix: "阅读稿", ext: "pdf", type: "application/pdf" },
  epub: { suffix: "电子书", ext: "epub", type: "application/epub+zip" },
};

export function safeFileStem(s: string): string {
  const cleaned = s.replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned || "未命名").slice(0, 40);
}

/** 正文统一是「段落之间一个空行」，这里拆干净，兼容偶发的单换行 */
function splitParagraphs(content: string): string[] {
  return content
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function collect(projectId: string, db: Db): BookData {
  const b = loadProjectBundle(projectId, db);
  const intro = (b.arcs.find((a) => a.kind === "blurb")?.summary ?? b.arcs.find((a) => a.kind === "logline")?.summary ?? "").trim();
  const chapters: BookChapter[] = b.chapters.map((c) => ({
    idx: c.chapter_idx,
    title: c.title,
    heading: `第${c.chapter_idx}章 ${c.title}`.trim(),
    paragraphs: splitParagraphs(c.content ?? ""),
    words: c.word_count ?? 0,
  }));
  return {
    title: b.project.title,
    intro,
    chapters,
    words: chapters.reduce((sum, c) => sum + c.words, 0),
  };
}

function chapterFileStem(c: BookChapter): string {
  return `第${String(c.idx).padStart(3, "0")}章 ${c.title}`.replace(/[\\/:*?"<>|]/g, "_");
}

/** 整本平台稿：第1章 标题 + 空行 + 段落，章节之间空两行；不给平台加缩进 */
function platformText(data: BookData): string {
  const out: string[] = [];
  for (const c of data.chapters) {
    out.push(c.heading, "");
    for (const p of c.paragraphs) out.push(p, "");
    out.push("");
  }
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n\n").trimEnd()}\n`;
}

function zipExplain(data: BookData, exportedAt: string): string {
  return [
    `《${data.title}》分章 TXT · 共 ${data.chapters.length} 章 · 约 ${data.words} 字`,
    "",
    "用途：番茄小说「批量上传章节」、起点作家后台导入、以及任何支持逐章粘贴的平台。",
    "",
    "用法：",
    "1. 打开平台的批量上传/导入章节入口，直接选这个 zip；",
    "2. 平台不支持 zip 时，解压后逐章复制 txt 内容粘贴；",
    "3. 每个 txt 的文件名就是「章节序号 + 标题」，正文首行也是同样的章节标题，平台可自动识别；",
    "4. 文件是 UTF-8 编码。若平台只认 GBK，用记事本另存为 ANSI/GBK 再上传。",
    "",
    `导出时间：${exportedAt}`,
    "由 Novel Generator 导出。",
    "",
  ].join("\n");
}

function docxParagraphs(data: BookData): DocxPara[] {
  const paras: DocxPara[] = [{ style: "title", text: data.title }, { style: "meta", text: `共 ${data.chapters.length} 章 · 约 ${data.words} 字` }];
  if (data.intro) {
    paras.push({ style: "blank", text: "" }, { style: "meta", text: "【简介】" });
    for (const line of data.intro.split(/\n+/)) if (line.trim()) paras.push({ style: "meta", text: line.trim() });
  }
  data.chapters.forEach((c) => {
    // 每章都另起一页：书名页/简介单独成页，正文从第 2 页开始
    paras.push({ style: "heading", text: c.heading, breakBefore: true });
    for (const p of c.paragraphs) paras.push({ style: "body", text: p });
  });
  return paras;
}

export async function buildBookFile(projectId: string, format: BookFormat, db: Db = ensureMigrated()): Promise<BookFile> {
  const data = collect(projectId, db);
  if (data.chapters.length === 0) throw new Error("这本书还没有任何正文，先写几章再导出");

  const meta = FORMAT_META[format];
  const filename = `${safeFileStem(data.title)}_${meta.suffix}.${meta.ext}`;
  const chars = data.chapters.reduce((sum, c) => sum + c.paragraphs.reduce((s, p) => s + p.length, 0), 0);
  const exportedAt = new Date().toLocaleString("zh-CN", { hour12: false });
  let bytes: Buffer;

  if (format === "txt-platform") {
    bytes = Buffer.from(platformText(data), "utf8");
  } else if (format === "zip") {
    const entries = data.chapters.map((c) => {
      const text = [c.heading, "", ...c.paragraphs.flatMap((p) => [p, ""])].join("\n").trimEnd() + "\n";
      return { name: `${chapterFileStem(c)}.txt`, data: text };
    });
    entries.unshift({ name: "导出说明.txt", data: zipExplain(data, exportedAt) });
    bytes = buildZip(entries);
  } else if (format === "docx") {
    bytes = buildDocx({ title: data.title, paragraphs: docxParagraphs(data) });
  } else if (format === "epub") {
    bytes = buildEpub({
      title: data.title,
      intro: data.intro,
      chapters: data.chapters.map((c) => ({ id: `ch${String(c.idx).padStart(3, "0")}`, title: c.heading, paragraphs: c.paragraphs })),
    });
  } else {
    const html = buildPrintHtml({
      title: data.title,
      intro: data.intro,
      chapters: data.chapters.map((c) => ({ heading: c.heading, paragraphs: c.paragraphs })),
    });
    bytes = htmlToPdf(html);
  }

  return { format, filename, contentType: meta.type, bytes, chapters: data.chapters.length, chars };
}
