import { getWritingGoal, saveWritingGoal } from "@/core/goals/store";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ goal: getWritingGoal(id) });
  } catch (e) {
    return handleError(e);
  }
}

export async function PUT(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ untilChapter?: number; targetWords?: number }>(req);
    const hasUntil = body.untilChapter !== undefined;
    const hasWords = body.targetWords !== undefined;
    if (!hasUntil && !hasWords) return fail("INVALID", "缺少目标参数", 422);

    const patch: { untilChapter?: number; targetWords?: number } = {};
    if (hasUntil) {
      const until = Math.floor(Number(body.untilChapter));
      if (!Number.isFinite(until) || until < 1) return fail("INVALID", "目标章数不合法", 422);
      patch.untilChapter = Math.min(project.target_chapters, until);
    }
    if (hasWords) {
      const words = Math.floor(Number(body.targetWords));
      if (!Number.isFinite(words) || words < 0) return fail("INVALID", "目标字数不合法", 422);
      patch.targetWords = words;
    }
    return ok({ goal: saveWritingGoal(id, patch) });
  } catch (e) {
    return handleError(e);
  }
}
