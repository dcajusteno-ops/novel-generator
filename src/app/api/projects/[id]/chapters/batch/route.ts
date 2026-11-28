import { writeChapter } from "@/core/chapters/write";
import { summarizeChapter } from "@/core/chapters/summary";
import { extractChapterState } from "@/core/state/state";
import { settleChapter } from "@/core/chapters/settle";
import { digestChapter } from "@/core/chapters/digest";
import { extractLedger } from "@/core/ledger/ledger";
import { generateChapterOutlines } from "@/core/outline/chapters";
import { findNextChapter, ensureVolumeOutlines } from "@/core/chapters/pipeline";
import { autoReworkEnabled, decideRework, reworkChapter } from "@/core/chapters/rework";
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
          let summaryFailed = 0;
          let stateFailed = 0;
          let settleFailed = 0;
          let reworkCount = 0;
          const reworked = new Set<number>();
          const autoRework = autoReworkEnabled(id, db);

          /** 摘要失败会让下一轮检测读到旧事实，重试一次并把失败数暴露到进度里 */
          const summarize = async (idx: number): Promise<void> => {
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const ok = await summarizeChapter(id, idx, db);
                if (ok) return;
              } catch {
                // 重试一次；仍失败则计数，不阻断正文生成
              }
            }
            summaryFailed += 1;
            setProgress({
              message: `第 ${idx} 章摘要生成失败（已重试），已累计 ${summaryFailed} 章；可在章节页手动重生成`,
              done: written.length,
              total: count,
            });
          };

          /** 摘要 + 状态卡合并成一次调用（P2）；失败再回退到两次调用 */
          const digest = async (idx: number): Promise<boolean> => {
            try {
              const dg = await digestChapter(id, idx, db, { signal });
              return dg !== null;
            } catch {
              return false;
            }
          };

          const settleNow = async (idx: number): Promise<string> => {
            const settled = await settleChapter(
              id,
              idx,
              {
                signal,
                onProgress: (message) => setProgress({ message, done: written.length, total: count }),
              },
              db,
            );
            return settled.status;
          };

          /** 状态卡 + 章末结算：状态卡抽完先与契约/规则对账，有偏差就定点补写一次再复核 */
          const captureState = async (idx: number): Promise<string | null> => {
            let st: Awaited<ReturnType<typeof extractChapterState>> = null;
            for (let attempt = 0; attempt < 2 && !st; attempt++) {
              try {
                st = await extractChapterState(id, idx, db, { signal });
              } catch {
                st = null;
              }
            }
            if (!st) {
              stateFailed += 1;
              setProgress({
                message: `第 ${idx} 章状态卡抽取失败（已重试），已累计 ${stateFailed} 章；可在工作台点「重建全书状态卡」`,
                done: written.length,
                total: count,
              });
              return null;
            }
            return await settleNow(idx);
          };

          let consecutiveFail = 0;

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
                onNotice: (message) => setProgress({ message, current: next.idx, done: written.length, total: count }),
              },
              db,
            );
            let settleStatus: string | null = null;
            if (await digest(next.idx)) settleStatus = await settleNow(next.idx);
            else {
              await summarize(next.idx);
              settleStatus = await captureState(next.idx);
            }

            // 结算没对平、或门禁里「必达点/事实/视角/复读/断章」挂了：按右侧未达成项把这章重写一遍（每章最多一次）
            let finalVerdict = r.verdict;
            let finalGates = r.gates;
            if (autoRework && !reworked.has(next.idx)) {
              const decision = decideRework({ settleStatus, verdict: r.verdict, gates: r.gates });
              if (decision.needed) {
                reworked.add(next.idx);
                setProgress({
                  message: `第 ${next.idx} 章：${decision.reasons.join("；")}，正在按右侧未达成项重写…`,
                  current: next.idx,
                  chars: 0,
                  done: written.length,
                  total: count,
                });
                try {
                  const rw = await reworkChapter(
                    id,
                    next.idx,
                    {
                      signal,
                      onProgress: (message) => setProgress({ message, current: next.idx, done: written.length, total: count }),
                      onDelta: (_delta, full) => {
                        setLiveText(full);
                        setProgress({ current: next.idx, chars: full.length });
                      },
                    },
                    db,
                  );
                  finalVerdict = rw.wrote.verdict;
                  finalGates = rw.wrote.gates;
                  settleStatus = rw.settleStatus;
                  reworkCount += 1;
                } catch (e) {
                  if (!signal.aborted) {
                    setProgress({
                      message: `第 ${next.idx} 章自动重写失败：${(e as Error).message}（保留上一版正文）`,
                      current: next.idx,
                      done: written.length,
                      total: count,
                    });
                  }
                }
              }
            }
            if (settleStatus === "unresolved") settleFailed += 1;
            written.push({ idx: next.idx, wordCount: r.wordCount });

            // 连续两章门禁失败就停：继续写只会把错误事实带进后文，修复成本更高。
            // 字数超限不算「写错」——它已经被压缩流程处理过，不能因此卡住整本进度。
            const hardFail = finalVerdict === "fail" && finalGates.some((g) => g.status === "fail" && g.key !== "wordCeiling");
            consecutiveFail = hardFail ? consecutiveFail + 1 : 0;
            if (consecutiveFail >= 2) {
              setProgress({
                message: `连续 2 章未通过质量门禁，已暂停：先修这两章再继续（避免错误滚大）`,
                current: next.idx,
                done: written.length,
                total: count,
              });
              break;
            }

            setProgress({
              message: `第 ${next.idx} 章完成：${r.wordCount} 字${summaryFailed ? ` · 摘要失败 ${summaryFailed} 章` : ""}${stateFailed ? ` · 状态卡失败 ${stateFailed} 章` : ""}${reworkCount ? ` · 自动重写 ${reworkCount} 章` : ""}${settleFailed ? ` · 结算未通过 ${settleFailed} 章` : ""}`,
              current: next.idx,
              chars: r.wordCount,
              done: written.length,
              total: count,
            });
          }

          // 写完这一批顺手抽台账：每 4 章约 1 次调用，缺省开启，可在台账页关掉
          if (written.length > 0 && !signal.aborted) {
            try {
              const cfgRow = db
                .prepare(`SELECT value_json FROM app_config WHERE key = ?`)
                .get(`ledger_auto:${id}`) as unknown as { value_json: string } | undefined;
              if (cfgRow?.value_json !== "off") {
                setProgress({ message: "正在抽取本批新增章节的数值台账…", done: written.length, total: count });
                await extractLedger(id, { setProgress, signal }, db, { chapters: written.map((w) => w.idx) });
              }
            } catch (e) {
              if (!signal.aborted) {
                setProgress({
                  message: `台账抽取失败（不影响正文）：${(e as Error).message.slice(0, 60)}`,
                  done: written.length,
                  total: count,
                });
              }
            }
          }

          return { written, summaryFailed, stateFailed, settleFailed };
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
