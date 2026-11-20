import { writeChapter } from "@/core/chapters/write";
import { summarizeChapter } from "@/core/chapters/summary";
import { generateChapterOutlines } from "@/core/outline/chapters";
import { findNextChapter, ensureVolumeOutlines } from "@/core/chapters/pipeline";
import { cancelJob, findRunningJob, getJobLive, getJobView, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok, readJson } from "@/server/http";
import { sseResponse } from "@/server/sse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

interface Body {
  /** 本次连续生成几章，默认 3，最多 5 */
  count?: number;
}

/**
 * 一键生成正文：作为后台任务运行。
 * 页面切走 / 换标签不会中断，回到页面后通过 /tasks 重新接上进度。
 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<Body>(req);
    const count = Math.max(1, Math.min(5, Math.floor(Number(body.count ?? 3)) || 3));
    const wantStream = (req.headers.get("accept") ?? "").includes("text/event-stream");

    const streamJob = (jobId: string) =>
      sseResponse(async (emit) => {
        emit("meta", { taskId: jobId });
        let sent = 0;
        let lastSnap = "";
        for (;;) {
          const live = getJobLive(jobId);
          if (live.length > sent) {
            emit("delta", { delta: live.slice(sent), len: live.length });
            sent = live.length;
          }
          const view = getJobView(id, jobId);
          if (!view) {
            emit("end", { status: "lost" });
            break;
          }
          // 任务在别的模块实例里跑时拿不到内存正文，退回数据库里持久化的末尾快照
          const snap = view.progress.liveText ?? "";
          if (live.length === 0 && snap && snap !== lastSnap) {
            emit("snapshot", { text: snap });
            lastSnap = snap;
          }
          if (view.status !== "running" && view.status !== "queued") {
            emit("end", { status: view.status });
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      });

    const already = findRunningJob(id, "chapter");
    if (already) {
      return wantStream ? streamJob(already.id) : ok({ taskId: already.id, running: true });
    }

    const db = ensureMigrated();
    const target = project.target_chapters;

    const job = startJob(
      {
        projectId: id,
        stage: "chapter",
        scopeKey: `count:${count}`,
        run: async ({ setProgress, setLiveText, signal }) => {
          const written: { idx: number; wordCount: number }[] = [];

          for (let n = 0; n < count; n++) {
            if (signal.aborted) break;
            const next = findNextChapter(db, id, target);
            if (!next) break;

            // 黄金三章由开篇方案负责，不能在这里绕过
            if (next.needsOutline && next.idx < 4) {
              throw new Error("第 1–3 章还没有章纲，先去「开篇方案」确认黄金三章");
            }

            if (next.needsOutline) {
              const to = Math.min(target, next.idx + 9);
              await ensureVolumeOutlines(db, id, next.idx, to, setProgress, count, written.length, signal);
              setProgress({
                message: `第 ${next.idx} 章还没有章纲，自动生成第 ${next.idx}–${to} 章…`,
                done: written.length,
                total: count,
              });
              await generateChapterOutlines(
                id,
                { from: next.idx, to },
                db,
                (p) => setProgress({ message: p.message, done: written.length, total: count }),
                signal,
              );
            }

            if (next.idx > 1) {
              const prev = db
                .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
                .get(id, next.idx - 1) as unknown as { content: string } | undefined;
              if (!prev || prev.content.length <= 300) {
                throw new Error(`第 ${next.idx - 1} 章还没有正文，不能跳写第 ${next.idx} 章`);
              }
            }

            setProgress({
              message: `正在写第 ${next.idx} 章…`,
              current: next.idx,
              chars: 0,
              done: written.length,
              total: count,
            });
            setLiveText("");
            const r = await writeChapter(
              {
                projectId: id,
                chapterIdx: next.idx,
                signal,
                onDelta: (_delta, full) => {
                  setLiveText(full);
                  setProgress({ current: next.idx, chars: full.length });
                },
              },
              db,
            );
            await summarizeChapter(id, next.idx, db).catch(() => null);
            written.push({ idx: next.idx, wordCount: r.wordCount });
            setProgress({
              message: `第 ${next.idx} 章完成：${r.wordCount} 字`,
              current: next.idx,
              chars: r.wordCount,
              done: written.length,
              total: count,
            });
          }

          return { written };
        },
      },
      db,
    );

    if (wantStream) return streamJob(job.id);
    return ok({ taskId: job.id, queued: true });
  } catch (e) {
    return handleError(e);
  }
}

/** 停止一键生成：已写的正文会保留 */
export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ cancelled: cancelJob(id, "chapter") });
  } catch (e) {
    return handleError(e);
  }
}

/**
 * 实时正文订阅：SSE 只负责把后台任务当前章节的新增文字推给页面。
 * 页面断开不会影响任务本身；重新进入页面时重新订阅即可。
 */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
  const taskId = new URL(req.url).searchParams.get("taskId");
  if (!taskId) return fail("INVALID", "缺少 taskId", 422);

  return sseResponse(async (emit) => {
    let sent = 0;
    for (;;) {
      const live = getJobLive(taskId);
      if (live.length > sent) {
        emit("delta", { delta: live.slice(sent), len: live.length });
        sent = live.length;
      }
      const view = getJobView(id, taskId);
      if (!view) break;
      if (view.status !== "running" && view.status !== "queued") {
        emit("end", { status: view.status });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  });
}
