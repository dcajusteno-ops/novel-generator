import { createHash } from "node:crypto";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { getProject } from "../db/repos/project.ts";
import { cleanChapterTitle } from "../chapters/title.ts";

/**
 * 手机阅读器的书文件格式（`.nvbook.json`）。
 *
 * PC 与手机之间的唯一数据契约：
 * - PC 推送时按此格式组装整本书发给手机；
 * - 手机导出时把同一格式 + 本地 baseHash / 阅读进度发回来；
 * - 任何一方都只认 `format/version`，不认识的版本直接拒绝，不猜。
 *
 * `baseHash` 是「这一章最后一次从 PC 收到时的正文 hash」。手机改过正文后，
 * 本地 content 的 hash 会和 baseHash 不同；PC 靠这一点判断到底是谁改的。
 */

export const PHONE_BOOK_FORMAT = "novel-reader-book";
export const PHONE_BOOK_VERSION = 1;

/** 单章正文上限（字符数）：比一整卷还长就不像正文了，防止误传大文件 */
export const PHONE_MAX_CHAPTER_CHARS = 4_000_000;
/** 整本书章节数上限 */
export const PHONE_MAX_CHAPTERS = 3000;

export interface PhoneLastRead {
  chapterIdx: number;
  /** 0~1 的滚动位置，只用于手机端续读 */
  ratio: number;
}

export interface PhoneChapter {
  chapterIdx: number;
  title: string;
  content: string;
  /** 上次从 PC 收到时的正文 sha256；手机本地新建或未同步过为 null */
  baseHash: string | null;
  /** 手机端最后修改时间（ms） */
  updatedAt: number;
}

export interface PhoneBook {
  format: typeof PHONE_BOOK_FORMAT;
  version: number;
  /** 与 project.id 一致 */
  bookId: string;
  title: string;
  syncedAt: number;
  lastRead: PhoneLastRead | null;
  chapters: PhoneChapter[];
}

export function contentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface BuildBookOptions {
  /** 默认 true；拉取对比只需要章节与 hash */
  db?: Db;
}

/** 从项目拼出要推给手机的书（只含已有正文的章节，不含番外）。 */
export function buildPhoneBook(projectId: string, db: Db = ensureMigrated()): PhoneBook {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");

  const rows = db
    .prepare(
      `SELECT chapter_idx, title, content, word_count, updated_at
         FROM chapter
        WHERE project_id = ? AND word_count > 0
        ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as {
    chapter_idx: number;
    title: string;
    content: string;
    word_count: number;
    updated_at: number;
  }[];

  if (rows.length === 0) throw new Error("这个项目还没有写好的正文，先写一章再推送");

  const chapters: PhoneChapter[] = rows.map((r) => {
    const content = String(r.content ?? "");
    if (content.length > PHONE_MAX_CHAPTER_CHARS) {
      throw new Error(`第 ${r.chapter_idx} 章超过 ${PHONE_MAX_CHAPTER_CHARS} 字，无法同步到手机`);
    }
    return {
      chapterIdx: Number(r.chapter_idx),
      // 老书标题是按章纲硬切的（「林晚策反老周拿到分化令伪造签名的证据，触」），
      // 手机屏幕窄，推送时顺手清洗一下，正文不动。
      title: cleanChapterTitle(String(r.title ?? ""), 24) || `第 ${r.chapter_idx} 章`,
      content,
      baseHash: contentHash(content),
      updatedAt: Number(r.updated_at ?? 0),
    };
  });

  return {
    format: PHONE_BOOK_FORMAT,
    version: PHONE_BOOK_VERSION,
    bookId: projectId,
    title: String(project.title ?? ""),
    syncedAt: Date.now(),
    // PC 不知道手机的阅读进度；推送时留空，手机 import 不会覆盖本地进度
    lastRead: null,
    chapters,
  };
}

export function serializePhoneBook(book: PhoneBook): string {
  return JSON.stringify(book);
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 严格解析外来书文件；错误信息直接给用户看。 */
export function parsePhoneBook(input: unknown): PhoneBook {
  const raw = typeof input === "string" ? safeJson(input) : input;
  const o = asRecord(raw);
  if (!o) throw new Error("书文件不是合法 JSON 对象");
  if (o.format !== PHONE_BOOK_FORMAT) throw new Error("不是阅读器书文件（format 不匹配）");
  const version = Number(o.version);
  if (version !== PHONE_BOOK_VERSION) {
    throw new Error(`书文件版本 ${String(o.version)} 不受支持，请升级阅读器`);
  }
  const bookId = typeof o.bookId === "string" ? o.bookId.trim() : "";
  if (!bookId) throw new Error("书文件缺少 bookId");
  const title = typeof o.title === "string" ? o.title : "";
  if (!Array.isArray(o.chapters) || o.chapters.length === 0) throw new Error("书文件没有章节");
  if (o.chapters.length > PHONE_MAX_CHAPTERS) throw new Error(`章节数超过上限 ${PHONE_MAX_CHAPTERS}`);

  const seen = new Set<number>();
  const chapters: PhoneChapter[] = o.chapters.map((item, i) => {
    const c = asRecord(item);
    if (!c) throw new Error(`第 ${i + 1} 条章节数据不合法`);
    const chapterIdx = Number(c.chapterIdx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) throw new Error(`第 ${i + 1} 条章节号不合法`);
    if (seen.has(chapterIdx)) throw new Error(`章节号 ${chapterIdx} 重复`);
    seen.add(chapterIdx);
    if (typeof c.content !== "string") throw new Error(`第 ${chapterIdx} 章缺少正文`);
    if (c.content.length > PHONE_MAX_CHAPTER_CHARS) throw new Error(`第 ${chapterIdx} 章正文过长`);
    const baseHash = typeof c.baseHash === "string" && /^[0-9a-f]{64}$/i.test(c.baseHash) ? c.baseHash.toLowerCase() : null;
    return {
      chapterIdx,
      title: typeof c.title === "string" ? c.title : "",
      content: c.content,
      baseHash,
      updatedAt: Number.isFinite(Number(c.updatedAt)) ? Number(c.updatedAt) : 0,
    };
  });
  chapters.sort((a, b) => a.chapterIdx - b.chapterIdx);

  const lr = asRecord(o.lastRead);
  const lastRead =
    lr && Number.isInteger(Number(lr.chapterIdx)) && Number(lr.chapterIdx) >= 1
      ? { chapterIdx: Number(lr.chapterIdx), ratio: clamp01(Number(lr.ratio) || 0) }
      : null;

  return {
    format: PHONE_BOOK_FORMAT,
    version: PHONE_BOOK_VERSION,
    bookId,
    title,
    syncedAt: Number.isFinite(Number(o.syncedAt)) ? Number(o.syncedAt) : 0,
    lastRead,
    chapters,
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    throw new Error("书文件不是合法 JSON");
  }
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** 估算书文件大小（UTF-8 字节），用于推送前的体积提示。 */
export function bookBytes(book: PhoneBook): number {
  return Buffer.byteLength(serializePhoneBook(book), "utf8");
}
