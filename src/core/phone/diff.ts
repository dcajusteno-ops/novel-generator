import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { countCjk } from "../quality/metrics.ts";
import { contentHash, type PhoneBook } from "./book.ts";

/**
 * 手机 → PC 的逐章差异。
 *
 * 判定全部基于三个 hash：
 * - `pcHash`：PC 数据库里现在的正文
 * - `phoneHash`：手机导出的正文
 * - `baseHash`：手机上次从 PC 收到的正文
 *
 * 因此不依赖时钟，也不怕两边时钟不准。
 */
export type PullStatus =
  /** 两边正文一样 */
  | "synced"
  /** 手机没改，PC 改过（不能拿旧内容覆盖 PC） */
  | "pc-only"
  /** 只有手机改过，可以安全应用 */
  | "phone-only"
  /** 两边都改过，需要用户决定 */
  | "conflict"
  /** 手机上有这章，PC 上没有（PC 删除过或手机本地新增） */
  | "phone-new";

export interface PullRow {
  chapterIdx: number;
  title: string;
  status: PullStatus;
  phoneWords: number;
  pcWords: number;
  phoneUpdatedAt: number;
  pcUpdatedAt: number;
  phoneHash: string;
  pcHash: string | null;
  baseHash: string | null;
}

export interface PullPlan {
  bookId: string;
  title: string;
  rows: PullRow[];
  /** 可默认勾选的章节：只有「仅手机改」 */
  safeChapters: number[];
}

export function planPull(projectId: string, book: PhoneBook, db: Db = ensureMigrated()): PullPlan {
  const pcRows = db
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
  const pcBy = new Map(pcRows.map((r) => [Number(r.chapter_idx), r]));

  const rows: PullRow[] = book.chapters.map((ch) => {
    const phoneHash = contentHash(ch.content);
    const phoneWords = countCjk(ch.content);
    const pc = pcBy.get(ch.chapterIdx);
    if (!pc) {
      return {
        chapterIdx: ch.chapterIdx,
        title: ch.title,
        status: "phone-new",
        phoneWords,
        pcWords: 0,
        phoneUpdatedAt: ch.updatedAt,
        pcUpdatedAt: 0,
        phoneHash,
        pcHash: null,
        baseHash: ch.baseHash,
      };
    }
    const pcHash = contentHash(String(pc.content ?? ""));
    const pcWords = Number(pc.word_count ?? 0);
    const base = ch.baseHash;
    let status: PullStatus;
    if (pcHash === phoneHash) status = "synced";
    else if (base && base === phoneHash) status = "pc-only";
    else if (base && base === pcHash) status = "phone-only";
    else if (!base) status = "conflict";
    else status = "conflict";
    return {
      chapterIdx: ch.chapterIdx,
      title: ch.title || String(pc.title ?? ""),
      status,
      phoneWords,
      pcWords,
      phoneUpdatedAt: ch.updatedAt,
      pcUpdatedAt: Number(pc.updated_at ?? 0),
      phoneHash,
      pcHash,
      baseHash: base,
    };
  });

  rows.sort((a, b) => a.chapterIdx - b.chapterIdx);
  return {
    bookId: book.bookId,
    title: book.title,
    rows,
    safeChapters: rows.filter((r) => r.status === "phone-only").map((r) => r.chapterIdx),
  };
}

/** 书里这一章的正文；不存在时返回 null（防止应用时错拿别的章）。 */
export function chapterContentOf(book: PhoneBook, chapterIdx: number): string | null {
  const hit = book.chapters.find((c) => c.chapterIdx === chapterIdx);
  return hit ? hit.content : null;
}
