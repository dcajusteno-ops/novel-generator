import { fixAuditIssues, rewriteAuditIssue } from "@/core/audit/fix";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

/**
 * 一键修复：按问题定位到较晚的章节做最小修订，修完自动重新检测。
 * body.issues 传报告里的问题下标；不传表示修复全部可自动修复项。
 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const already = findRunningJob(id, "audit.fix");
    if (already) return ok({ taskId: already.id, running: true });

    const busy =
      findRunningJob(id, "audit") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter") ??
      findRunningJob(id, "chapter.outline");
    if (busy) return fail("BUSY", "已有生成/检测任务在运行，等它完成或先停止再修复", 409);

    const body = await readJson<{ issues?: number[]; mode?: "rewrite" }>(req);
    const issues = Array.isArray(body.issues)
      ? body.issues.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n >= 0)
      : undefined;

    if (body.mode === "rewrite") {
      if (issues?.length !== 1) return fail("BAD_REQUEST", "整章重写一次只能选一条问题", 400);
      const job = startJob({
        projectId: id,
        stage: "audit.fix",
        scopeKey: `rewrite:${issues[0]}`,
        run: async ({ setProgress, signal }) => {
          return rewriteAuditIssue(id, issues[0], { setProgress, signal });
        },
      });
      return ok({ taskId: job.id, queued: true });
    }

    const job = startJob({
      projectId: id,
      stage: "audit.fix",
      scopeKey: issues?.length ? issues.join(",") : "all",
      run: async ({ setProgress, signal }) => {
        return fixAuditIssues(id, issues, { setProgress, signal });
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
    return ok({ cancelled: cancelJob(id, "audit.fix") });
  } catch (e) {
    return handleError(e);
  }
}
