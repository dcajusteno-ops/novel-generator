import { getAuditReport, runAudit } from "@/core/audit/audit";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

/** 读取上一次全文检测报告 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ report: getAuditReport(id) });
  } catch (e) {
    return handleError(e);
  }
}

/** 启动全文检测（后台任务，页面轮询 /tasks 看进度） */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<{ from?: number; to?: number; mode?: string }>(req);
    const mode = body.mode === "facts" ? ("facts" as const) : ("full" as const);
    const already = findRunningJob(id, "audit");
    if (already) return ok({ taskId: already.id, running: true });

    const job = startJob({
      projectId: id,
      stage: "audit",
      scopeKey: `${body.from ?? ""}-${body.to ?? ""}-${mode}`,
      run: async ({ setProgress, signal }) => {
        return runAudit(id, { from: body.from, to: body.to, mode }, { setProgress, signal });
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
    return ok({ cancelled: cancelJob(id, "audit") });
  } catch (e) {
    return handleError(e);
  }
}
