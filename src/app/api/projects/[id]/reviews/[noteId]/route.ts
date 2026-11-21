import { applyReviewNote, dismissReviewNote, getReviewNote, locateNote } from "@/core/review/notes";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string; noteId: string }> };

/** 对一条意见执行「定位检索 → 定点修复 → 独立复检」，后台任务可续看/取消 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, noteId } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    if (!getReviewNote(id, noteId)) return fail("NOT_FOUND", "意见不存在", 404);

    const busy =
      findRunningJob(id, "audit") ??
      findRunningJob(id, "audit.fix") ??
      findRunningJob(id, "repair.all") ??
      findRunningJob(id, "review.fix") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter");
    if (busy) return fail("BUSY", "已有生成/检测/修复任务在运行，等它完成后再修这条意见", 409);

    const job = startJob({
      projectId: id,
      stage: "review.fix",
      scopeKey: noteId,
      run: async ({ setProgress, signal }) => applyReviewNote(id, noteId, { setProgress, signal }),
    });
    return ok({ taskId: job.id, queued: true });
  } catch (e) {
    return handleError(e);
  }
}

/** 重新定位或忽略 */
export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id, noteId } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = (await req.json().catch(() => ({}))) as { status?: string; relocate?: boolean };
    if (body.relocate) {
      const matches = await locateNote(id, noteId, undefined);
      return ok({ note: getReviewNote(id, noteId)?.note ?? null, matches });
    }
    if (body.status === "dismissed") {
      dismissReviewNote(id, noteId);
      return ok({ note: getReviewNote(id, noteId)?.note ?? null });
    }
    return fail("BAD_REQUEST", "只支持 {status:'dismissed'} 或 {relocate:true}", 400);
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ cancelled: cancelJob(id, "review.fix") });
  } catch (e) {
    return handleError(e);
  }
}
