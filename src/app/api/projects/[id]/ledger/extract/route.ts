import { extractLedger } from "@/core/ledger/ledger";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

/** 启动数值台账抽取（后台任务，按章缓存，不修改正文） */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const already = findRunningJob(id, "ledger.extract");
    if (already) return ok({ taskId: already.id, running: true });

    const busy =
      findRunningJob(id, "audit") ??
      findRunningJob(id, "audit.fix") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter");
    if (busy) return fail("BUSY", "已有生成/检测任务在运行，等它完成后再抽取台账", 409);

    const body = await readJson<{ chapters?: number[] }>(req);
    const chapters = Array.isArray(body.chapters)
      ? [...new Set(body.chapters.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n > 0))].sort(
          (a, b) => a - b,
        )
      : [];

    const job = startJob({
      projectId: id,
      stage: "ledger.extract",
      scopeKey: chapters.length ? `${chapters[0]}-${chapters[chapters.length - 1]}` : "all",
      run: async ({ setProgress, signal }) => {
        return extractLedger(id, { setProgress, signal }, undefined, {
          chapters: chapters.length ? chapters : undefined,
        });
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
    return ok({ cancelled: cancelJob(id, "ledger.extract") });
  } catch (e) {
    return handleError(e);
  }
}
