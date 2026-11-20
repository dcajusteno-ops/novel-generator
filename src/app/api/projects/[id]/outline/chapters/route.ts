import { generateChapterOutlines, getChapterOutlines } from "@/core/outline/chapters";
import { findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ state: getChapterOutlines(id) });
  } catch (e) {
    return handleError(e);
  }
}

interface Body {
  from?: number;
  to?: number;
  /** 同步等待结果（给脚本/调试用）；页面默认走后台任务，切页不会中断 */
  sync?: boolean;
}

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<Body>(req);
    const from = Math.max(4, Math.min(project.target_chapters, Number(body.from ?? 4)));
    const to = Math.min(
      project.target_chapters,
      Math.max(from, Number(body.to ?? Math.min(from + 9, project.target_chapters))),
    );

    if (body.sync) {
      const result = await generateChapterOutlines(id, { from, to });
      return ok({ ...result, state: getChapterOutlines(id) });
    }

    const already = findRunningJob(id, "chapter.outline");
    if (already) {
      return ok({ taskId: already.id, queued: true, state: getChapterOutlines(id) });
    }

    const job = startJob({
      projectId: id,
      stage: "chapter.outline",
      scopeKey: `${from}-${to}`,
      run: async ({ setProgress, signal }) => {
        return generateChapterOutlines(id, { from, to }, undefined, setProgress, signal);
      },
    });

    return ok({
      taskId: job.id,
      queued: true,
      from,
      to,
      state: getChapterOutlines(id),
    });
  } catch (e) {
    return handleError(e);
  }
}
