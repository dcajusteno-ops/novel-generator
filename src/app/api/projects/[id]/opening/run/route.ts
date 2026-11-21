import { writeChapter } from "@/core/chapters/write";
import { summarizeChapter } from "@/core/chapters/summary";
import { extractChapterState } from "@/core/state/state";
import { extractCanon } from "@/core/opening/extractCanon";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, readJson } from "@/server/http";
import { sseResponse } from "@/server/sse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

interface Body {
  chapters?: number[];
  /** 全部写完后是否自动抽开篇契约 */
  extractCanon?: boolean;
}

/**
 * 黄金三章串行生成。
 * 关键约束：第 2 章必须等第 1 章的正文与摘要落库后才开始，否则三章各自为战。
 */
export async function POST(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const project = getProject(id);
  if (!project) return fail("NOT_FOUND", "项目不存在", 404);

  const body = await readJson<Body>(req);
  const list = (body.chapters?.length ? body.chapters : [1, 2, 3])
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 3)
    .sort((a, b) => a - b);
  if (list.length === 0) return fail("INVALID", "章节范围不合法", 422);

  const wantStream = (req.headers.get("accept") ?? "").includes("text/event-stream");
  if (!wantStream) {
    const out = [];
    for (const idx of list) {
      const r = await writeChapter({ projectId: id, chapterIdx: idx });
      await summarizeChapter(id, idx).catch(() => null);
      // 开篇三章也要有状态卡，否则第 4 章的【当前状态】是空的
      await extractChapterState(id, idx, ensureMigrated()).catch(() => null);
      out.push(r);
    }
    let canon = null;
    if (body.extractCanon) canon = await extractCanon(id, list).catch(() => null);
    return Response.json({ ok: true, data: { results: out, canon } });
  }

  return sseResponse(async (emit, signal) => {
    emit("meta", { chapters: list, mode: "serial", projectId: id });
    const done: number[] = [];

    for (const idx of list) {
      emit("chapter", { idx, phase: "start" });
      const r = await writeChapter({
        projectId: id,
        chapterIdx: idx,
        signal,
        onDelta: (delta, full) => emit("delta", { idx, delta, len: full.length }),
      });
      emit("check", {
        idx,
        verdict: r.verdict,
        wordCount: r.wordCount,
        summary: r.summary,
        gates: r.gates,
      });
      const s = await summarizeChapter(id, idx).catch(() => null);
      await extractChapterState(id, idx, ensureMigrated()).catch(() => null);
      emit("chapter", { idx, phase: "done", chapterId: r.chapterId, summary: s?.l1 ?? null, wordCount: r.wordCount });
      done.push(idx);
    }

    if (body.extractCanon && done.length > 0) {
      emit("canon", { phase: "start" });
      try {
        const c = await extractCanon(id, done);
        emit("canon", { phase: "done", constraints: c.constraints, dropped: c.droppedQuotes, revision: c.revision });
      } catch (e) {
        emit("canon", { phase: "error", message: (e as Error).message });
      }
    }

    const db = ensureMigrated();
    const rows = db
      .prepare(`SELECT chapter_idx, status, word_count FROM chapter WHERE project_id = ? AND chapter_idx <= 3 ORDER BY chapter_idx`)
      .all(id) as unknown as { chapter_idx: number; status: string; word_count: number }[];
    // 注意：sseResponse 结束时还会发一个 done，这里用 summary 区分，避免和终态重名
    emit("summary", { chapters: rows });
  });
}
