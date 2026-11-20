import { autoRepair } from "@/core/repair/autoRepair";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

type Ctx = { params: Promise<{ id: string }> };

/**
 * 一键全书自动修复：状态卡 → 检测 → 逐条模型修复（数值/物品/时间线）→ 复检 → 终检。
 * 全程后台任务，可刷新页面续看进度，可取消；单条修复失败会自动回滚，不留半成品。
 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const already = findRunningJob(id, "repair.all");
    if (already) return ok({ taskId: already.id, running: true });

    const busy =
      findRunningJob(id, "audit") ??
      findRunningJob(id, "audit.fix") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter") ??
      findRunningJob(id, "chapter.outline") ??
      findRunningJob(id, "ledger.extract") ??
      findRunningJob(id, "state.rebuild");
    if (busy) return fail("BUSY", "已有生成/检测任务在运行，等它完成后再开始自动修复", 409);

    const body = await readJson<{ from?: number; to?: number; maxRounds?: number; fixBatch?: number }>(req);
    const from = Number.isFinite(Number(body.from)) ? Math.max(1, Math.floor(Number(body.from))) : undefined;
    const to = Number.isFinite(Number(body.to)) ? Math.floor(Number(body.to)) : undefined;
    const maxRounds = Number.isFinite(Number(body.maxRounds)) ? Math.max(1, Math.min(40, Number(body.maxRounds))) : 12;
    const fixBatch = Number.isFinite(Number(body.fixBatch)) ? Math.max(1, Math.min(20, Number(body.fixBatch))) : 10;

    const job = startJob({
      projectId: id,
      stage: "repair.all",
      scopeKey: `${from ?? 1}-${to ?? ""}`,
      run: async ({ setProgress, signal }) =>
        autoRepair(id, { setProgress, signal }, undefined, { from, to, maxRounds, fixBatch }),
    });

    return ok({ taskId: job.id, queued: true });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ cancelled: cancelJob(id, "repair.all") });
  } catch (e) {
    return handleError(e);
  }
}
