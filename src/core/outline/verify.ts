import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { getProject } from "../db/repos/project.ts";
import {
  alignmentForProject,
  chaptersAlignmentForProject,
  type ChaptersAlignment,
  type ProjectAlignment,
} from "./align.ts";
import { getOutline, validateBookOutline, type BookOutlinePayload, type OutlineIssue } from "./generate.ts";

/**
 * 全书大纲核验：把「总纲 / 卷纲 / 章纲」三层校验一次跑完，给一个总账。
 *
 * 单独存在的原因：生成完一卷或一批章纲之后，各页面只有自己那一层的结果；
 * 改完东西（重生成卷纲、补伏笔、改总纲）之后需要一个地方确认「整体是不是还对得上」。
 */
export interface OutlineVerify {
  /** 总纲自身的结构问题（区间、幕数、伏笔计划等） */
  book: OutlineIssue[];
  volumes: ProjectAlignment;
  chapters: ChaptersAlignment;
  summary: {
    volumes: number;
    volumeWarn: number;
    volumeError: number;
    chapters: number;
    chapterWarn: number;
    chapterError: number;
    bookError: number;
    bookWarn: number;
    /** 三层全清才算 ok */
    ok: boolean;
  };
}

/** 从库里把总纲拼成校验用的 payload：表里拆成 book_outline + outline_volume + foreshadow 三处。 */
function readBookPayload(projectId: string, db: Db): BookOutlinePayload | null {
  const row = db
    .prepare(`SELECT logline, theme, ending, acts_json FROM book_outline WHERE project_id = ?`)
    .get(projectId) as { logline: string; theme: string; ending: string; acts_json: string } | undefined;
  if (!row) return null;
  const detailRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as { detail_json: string } | undefined;
  const vols = db
    .prepare(
      `SELECT idx, title, from_chapter, to_chapter, goal FROM outline_volume WHERE project_id = ? ORDER BY idx`,
    )
    .all(projectId) as { idx: number; title: string; from_chapter: number; to_chapter: number; goal: string }[];
  const fs = db
    .prepare(`SELECT key, plant_chapter, due_chapter FROM foreshadow WHERE project_id = ? ORDER BY plant_chapter`)
    .all(projectId) as { key: string; plant_chapter: number; due_chapter: number | null }[];
  try {
    return {
      logline: row.logline,
      theme: row.theme,
      ending: row.ending,
      acts: JSON.parse(row.acts_json || "[]"),
      volumes: vols.map((v) => ({
        idx: v.idx,
        title: v.title,
        fromChapter: v.from_chapter,
        toChapter: v.to_chapter,
        goal: v.goal,
      })),
      foreshadowPlan: fs.map((f) => ({ key: f.key, plantAt: f.plant_chapter, dueAt: f.due_chapter ?? 0 })),
      detail: JSON.parse(detailRow?.detail_json ?? "{}"),
    } as BookOutlinePayload;
  } catch {
    return null;
  }
}

export function verifyOutline(projectId: string, db: Db = ensureMigrated()): OutlineVerify {
  const project = getProject(projectId);
  const payload = readBookPayload(projectId, db);
  const book = payload ? validateBookOutline(payload, project?.target_chapters ?? 0) : [];
  const volumes = alignmentForProject(projectId, db);
  const chapters = chaptersAlignmentForProject(projectId, db);

  const bookError = book.filter((i) => i.level === "error").length;
  const bookWarn = book.filter((i) => i.level === "warn").length;

  return {
    book,
    volumes,
    chapters,
    summary: {
      volumes: volumes.summary.volumes,
      volumeWarn: volumes.summary.warn,
      volumeError: volumes.summary.error,
      chapters: chapters.summary.chapters,
      chapterWarn: chapters.summary.warn,
      chapterError: chapters.summary.error,
      bookError,
      bookWarn,
      ok: bookError === 0 && volumes.summary.error === 0 && chapters.summary.error === 0,
    },
  };
}
