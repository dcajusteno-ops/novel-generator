import { auditAndStore, hardFails, writeAndRepair } from "@/core/chapters/repair";
import { reviseChapter } from "@/core/chapters/revise";
import { auditFacts } from "@/core/continuity/factAudit";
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

/** 整章返修的轮数上限：一轮内部已经有 3 次写/改，两轮足够把「重写一次还是没过」兜住 */
const MAX_REPAIR_CYCLES = 2;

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
    // 巡航正写到这一章时先让它写完：两个任务同时写同一章会互相覆盖正文/版本
    const cruise = findActiveJob(id, "autopilot");
    const cruiseAt = cruise?.progress?.current;
    if (cruiseAt === chapterIdx) {
      return fail("BUSY", `自动巡航正在写第 ${chapterIdx} 章，等这一章完成后再单独重写`, 409);
    }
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
            // 「重新生成」不再是单发：写完体检，没过就按失败项定点返修/整章重写，
            // 最后留质量最好的一版——用户点一次就应该能过关。
            // 如果一整轮返修后硬性门禁还没过，再跑一轮整章重写：这一轮的提示里
            // 已经带上上一版没过的那几条（misses 从 chapter_quality 里读），
            // 等于把失败原因显式交回给模型，而不是让用户再点一次。
            const repairOpts = {
              signal,
              onDelta: (_delta: string, full: string) => {
                setLiveText(full);
                setProgress({ current: chapterIdx, chars: full.length });
              },
              onProgress: (message: string) => setProgress({ message }),
            };
            let r = await writeAndRepair(id, chapterIdx, repairOpts, db);
            for (let cycle = 1; cycle < MAX_REPAIR_CYCLES && !signal.aborted; cycle++) {
              const hard = hardFails(r.gates);
              if (hard.length === 0) break;
              setProgress({
                message: `第 ${chapterIdx} 章第 ${cycle} 轮返修后还有「${hard
                  .map((g) => g.name)
                  .join("、")}」没过，按失败项再整章重写一轮…`,
              });
              r = await writeAndRepair(id, chapterIdx, repairOpts, db);
            }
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
            // 结算可能改了正文：重跑门禁，面板与库里正文保持一致（否则会一直挂着旧的「未通过」）
            let final = auditAndStore(id, chapterIdx, db);
            // 规则自检（跨章物品/任务/人名冲突）也要在这一次生成里闭环：
            // 只把正文写通、账本冲突还挂着，用户点多少次「重新生成」面板都还是红的。
            for (let round = 0; round < 2; round++) {
              const issues = auditFacts(id, db, { from: Math.max(1, chapterIdx - 5), to: chapterIdx }).filter(
                (i) => i.severity === "error" && i.chapters.includes(chapterIdx),
              );
              if (issues.length === 0) break;
              setProgress({
                message: `第 ${chapterIdx} 章还有 ${issues.length} 处规则冲突，正在按冲突改写：${issues[0]!.description.slice(0, 50)}`,
              });
              const instruction = [
                "这一版正文还有下面几处跨章规则冲突，必须在本章内写清楚（补一句动作/对话让它成立），不要改动其它内容：",
                ...issues.map((i) => `- ${i.description}${i.suggestion ? `（${i.suggestion}）` : ""}`),
              ].join("\n");
              // 冲突返修只是锦上添花：任何一步失败都不要把已经写好的这一章判成失败任务。
              try {
                await reviseChapter(id, chapterIdx, { instruction, signal, temperature: 0.4 }, db);
                await extractChapterState(id, chapterIdx, db, { signal, force: true }).catch(() => null);
                await settleChapter(id, chapterIdx, { signal }, db).catch(() => null);
                final = auditAndStore(id, chapterIdx, db);
              } catch (e) {
                setProgress({
                  message: `第 ${chapterIdx} 章按冲突改写没成功（${e instanceof Error ? e.message : String(e)}），已保留刚写好的正文。`,
                });
                break;
              }
            }
            const left = auditFacts(id, db, { from: Math.max(1, chapterIdx - 5), to: chapterIdx }).filter(
              (i) => i.severity === "error" && i.chapters.includes(chapterIdx),
            );
            setProgress({
              message:
                `第 ${chapterIdx} 章体检：${final.metrics.cjk} 字，判定 ${final.verdict.verdict}` +
                (r.attempts.length > 1 ? `（共 ${r.attempts.length} 次尝试，保留第 ${r.keptAttempt} 次）` : "") +
                (left.length ? `；仍有 ${left.length} 处规则冲突没修掉，可在「质量」页用「一键修复本章规则冲突」处理。` : ""),
            });
            return { ...r, finalVerdict: final.verdict.verdict };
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
      /** 上一次推给页面的进度说明：返修循环的每一步都要让用户看见 */
      let lastNote = "";

      for (;;) {
        const live = getJobLive(jobId!);
        if (live.length > sent) {
          emit("delta", { delta: live.slice(sent), len: live.length });
          sent = live.length;
        }

        const v = getJobView(id, jobId!, db);
        if (!v) throw new Error("任务状态丢失");

        const note = v.progress?.message ?? "";
        if (note && note !== lastNote) {
          lastNote = note;
          emit("note", { message: note });
        }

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
