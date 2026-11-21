import { writeChapter } from "@/core/chapters/write";
import { summarizeChapter } from "@/core/chapters/summary";
import { settleChapter } from "@/core/chapters/settle";
import { extractChapterState } from "@/core/state/state";
import { findActiveJob, getJobLive, getJobView, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";
import { sseResponse } from "@/server/sse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string; idx: string }> };

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    // 链式硬依赖：不允许跳写
    if (chapterIdx > 1) {
      const prev = await prevAccepted(id, chapterIdx);
      if (!prev) {
        return fail("GATE_BLOCKED", `第 ${chapterIdx - 1} 章还没有正文，不能跳写`, 409, {
          hint: "正文按顺序生成，否则上一章结尾无法承接",
        });
      }
    }

    const db = ensureMigrated();
    const stage = "chapter.write";
    const running = findActiveJob(id, stage);
    if (running && running.scopeKey !== String(chapterIdx)) {
      return fail("BUSY", `正在写第 ${running.scopeKey} 章，请等它完成`, 409);
    }

    let jobId = running?.id ?? null;
    if (!jobId) {
      const job = startJob(
        {
          projectId: id,
          stage,
          scopeKey: String(chapterIdx),
          run: async ({ setProgress, setLiveText, signal }) => {
            const r = await writeChapter(
              {
                projectId: id,
                chapterIdx,
                signal,
                onDelta: (_delta, full) => {
                  setLiveText(full);
                  setProgress({ current: chapterIdx, chars: full.length });
                },
              },
              db,
            );
            await summarizeChapter(id, chapterIdx, db).catch(() => null);
            // 单章生成同样要落状态卡，否则下一章没有权威数值基线
            await extractChapterState(id, chapterIdx, db, { signal, force: true }).catch(() => null);
            // 写完即结算：与批量/自动巡航保持一致，偏差当场补平或回滚
            const settled = await settleChapter(
              id,
              chapterIdx,
              { signal, onProgress: (message) => setProgress({ message }) },
              db,
            ).catch(() => null);
            if (settled) setProgress({ message: `第 ${chapterIdx} 章结算：${settled.status}` });
            return r;
          },
        },
        db,
      );
      jobId = job.id;
    }

    const wantStream = (req.headers.get("accept") ?? "").includes("text/event-stream");
    if (!wantStream) {
      for (;;) {
        const v = getJobView(id, jobId, db);
        if (!v) throw new Error("任务状态丢失");
        if (v.status === "done") break;
        if (v.status === "failed") throw new Error(v.error?.message ?? "生成失败");
        if (v.status === "cancelled") break;
        await sleep(500);
      }
      const ch = db
        .prepare(`SELECT id, word_count, status FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
        .get(id, chapterIdx) as unknown as { id: string; word_count: number; status: string } | undefined;
      return ok({
        taskId: jobId,
        result: ch ? { chapterId: ch.id, chapterIdx, wordCount: ch.word_count, status: ch.status } : null,
      });
    }

    return sseResponse(async (emit) => {
      emit("meta", { chapterIdx, projectId: id, taskId: jobId });
      let sent = 0;

      for (;;) {
        const live = getJobLive(jobId!);
        if (live.length > sent) {
          emit("delta", { delta: live.slice(sent), len: live.length });
          sent = live.length;
        }

        const v = getJobView(id, jobId!, db);
        if (!v) throw new Error("任务状态丢失");

        if (v.status === "done") {
          const ch = db
            .prepare(`SELECT id, word_count, status FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
            .get(id, chapterIdx) as unknown as
            | { id: string; word_count: number; status: string }
            | undefined;
          if (ch) {
            const q = db
              .prepare(
                `SELECT verdict FROM chapter_quality WHERE project_id = ? AND chapter_id = ?
                  ORDER BY created_at DESC LIMIT 1`,
              )
              .get(id, ch.id) as unknown as { verdict: string } | undefined;
            emit("check", {
              verdict: q?.verdict ?? "warn",
              wordCount: ch.word_count,
              summary: `${ch.word_count} 字`,
            });
            emit("chapter", { chapterId: ch.id, status: ch.status });
            const s = db
              .prepare(`SELECT l1, l2, mood FROM chapter_summary WHERE chapter_id = ?`)
              .get(ch.id) as unknown as { l1: string; l2: string; mood: string } | undefined;
            if (s) emit("summary", s);
          }
          break;
        }
        if (v.status === "failed") throw new Error(v.error?.message ?? "生成失败");
        if (v.status === "cancelled") break;

        await sleep(300);
      }
    });
  } catch (e) {
    return handleError(e);
  }
}

async function prevAccepted(projectId: string, chapterIdx: number): Promise<boolean> {
  const { ensureMigrated } = await import("@/core/db/migrate");
  const db = ensureMigrated();
  const row = db
    .prepare(`SELECT status, content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx - 1) as unknown as { status: string; content: string } | undefined;
  return Boolean(row && row.content.length > 300);
}
