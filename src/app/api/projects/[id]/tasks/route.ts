import { cancelJob, listJobs } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 查询后台任务：页面切走再回来，靠它重新接上进度 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok(listJobs(id));
  } catch (e) {
    return handleError(e);
  }
}

/** 停止某个阶段的任务，例如 stage=chapter */
export async function DELETE(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const stage = new URL(req.url).searchParams.get("stage");
    if (!stage) return fail("INVALID", "缺少 stage", 422);
    return ok({ cancelled: cancelJob(id, stage) });
  } catch (e) {
    return handleError(e);
  }
}
