import { settleChapter } from "@/core/chapters/settle";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

type Ctx = { params: Promise<{ id: string }> };

interface PendingRow {
  chapter_idx: number;
  note: string | null;
  updated_at: number | null;
  word_count: number;
  status: string | null;
}

/**
 * 待结算 = 上次没对平（unresolved）+ 写完但从未结算过的章。
 * 后者以前会被漏掉：开篇三章、旧版本生成的章都没有 chapter_settle 行。
 */
function pendingChapters(projectId: string) {
  const db = ensureMigrated();
  return db
    .prepare(
      `SELECT c.chapter_idx, cs.status, cs.note, cs.updated_at, c.word_count
         FROM chapter c
         LEFT JOIN chapter_settle cs
           ON cs.project_id = c.project_id AND cs.chapter_idx = c.chapter_idx
        WHERE c.project_id = ? AND c.word_count > 300
          AND (cs.status = 'unresolved' OR cs.id IS NULL)
        ORDER BY c.chapter_idx`,
    )
    .all(projectId) as unknown as PendingRow[];
}

/** 列出待结算章，供页面批量结算 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const pending = pendingChapters(id);
    return ok({
      pending,
      unsettled: pending.filter((r) => !r.status).length,
      unresolved: pending.filter((r) => r.status === "unresolved").length,
    });
  } catch (e) {
    return handleError(e);
  }
}

/** 批量重结算：逐章抽状态卡 → 对账 → 必要时补写 → 复抽；对不平自动回滚 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const already = findRunningJob(id, "settle.batch");
    if (already) return ok({ taskId: already.id, running: true });

    const busy =
      findRunningJob(id, "audit") ??
      findRunningJob(id, "audit.fix") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter") ??
      findRunningJob(id, "chapter.outline") ??
      findRunningJob(id, "ledger.extract") ??
      findRunningJob(id, "state.rebuild") ??
      findRunningJob(id, "repair.all");
    if (busy) return fail("BUSY", "已有生成/检测任务在运行，等它完成后再结算", 409);

    const rows = pendingChapters(id);
    if (!rows.length) return ok({ taskId: null, total: 0 });

    const job = startJob({
      projectId: id,
      stage: "settle.batch",
      scopeKey: `settle-${rows.length}`,
      run: async ({ setProgress, signal }) => {
        const totals = { total: rows.length, clean: 0, settled: 0, unresolved: 0, skipped: 0 };
        for (let i = 0; i < rows.length; i++) {
          if (signal?.aborted) break;
          const row = rows[i]!;
          setProgress({
            message: `结算第 ${row.chapter_idx} 章（${i + 1}/${rows.length}）`,
            current: row.chapter_idx,
            done: i,
            total: rows.length,
          });
          const r = await settleChapter(id, row.chapter_idx, {
            signal,
            onProgress: (m) => setProgress({ message: m, current: row.chapter_idx, done: i, total: rows.length }),
          });
          totals[r.status] += 1;
        }
        setProgress({
          message: `结算完成：对平 ${totals.clean} 章、补平 ${totals.settled} 章、待处理 ${totals.unresolved} 章、跳过 ${totals.skipped} 章`,
          done: rows.length,
          total: rows.length,
        });
        return totals;
      },
    });

    return ok({ taskId: job.id, queued: true, total: rows.length });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ cancelled: cancelJob(id, "settle.batch") });
  } catch (e) {
    return handleError(e);
  }
}
