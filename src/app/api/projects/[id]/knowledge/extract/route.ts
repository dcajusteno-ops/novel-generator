import { getProject } from "@/core/db/repos/project";
import { extractKnowledge } from "@/core/knowledge/extract";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 1800;

type Ctx = { params: Promise<{ id: string }> };

/** 从已写正文抽取知识库（后台任务，不修改正文） */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const already = findRunningJob(id, "knowledge.extract");
    if (already) return ok({ taskId: already.id, running: true });

    const busy =
      findRunningJob(id, "audit") ??
      findRunningJob(id, "audit.fix") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter") ??
      findRunningJob(id, "ledger.extract");
    if (busy) return fail("BUSY", "已有生成/检测任务在运行，等它完成后再抽取知识库", 409);

    const body = await readJson<{ chapters?: number[]; maxChapters?: number }>(req);
    const chapters = Array.isArray(body.chapters)
      ? [...new Set(body.chapters.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b)
      : [];
    const maxChapters = Number(body.maxChapters) > 0 ? Math.floor(Number(body.maxChapters)) : undefined;

    const job = startJob({
      projectId: id,
      stage: "knowledge.extract",
      scopeKey: chapters.length ? `${chapters[0]}-${chapters[chapters.length - 1]}` : (maxChapters ? `last-${maxChapters}` : "all"),
      run: async ({ setProgress, signal }) => {
        return extractKnowledge(id, { setProgress, signal }, undefined, {
          chapters: chapters.length ? chapters : undefined,
          maxChapters,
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
    return ok({ cancelled: cancelJob(id, "knowledge.extract") });
  } catch (e) {
    return handleError(e);
  }
}
