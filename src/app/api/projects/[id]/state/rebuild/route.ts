import { rebuildStates } from "@/core/state/state";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

/** 重建全书状态卡（后台逐章抽取，可断点续跑，不修改正文） */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const already = findRunningJob(id, "state.rebuild");
    if (already) return ok({ taskId: already.id, running: true });

    const busy =
      findRunningJob(id, "audit") ??
      findRunningJob(id, "audit.fix") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter") ??
      findRunningJob(id, "ledger.extract");
    if (busy) return fail("BUSY", "已有生成/检测任务在运行，等它完成后再重建状态卡", 409);

    const body = await readJson<{ from?: number; to?: number; force?: boolean }>(req);
    const from = Number.isFinite(Number(body.from)) ? Math.max(1, Math.floor(Number(body.from))) : 1;
    const to = Number.isFinite(Number(body.to)) ? Math.floor(Number(body.to)) : undefined;

    const job = startJob({
      projectId: id,
      stage: "state.rebuild",
      scopeKey: to ? `${from}-${to}` : `${from}-`,
      run: async ({ setProgress, signal }) => {
        return rebuildStates(id, { setProgress, signal }, undefined, { from, to, force: Boolean(body.force) });
      },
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
    return ok({ cancelled: cancelJob(id, "state.rebuild") });
  } catch (e) {
    return handleError(e);
  }
}
