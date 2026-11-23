import { alignmentForProject } from "@/core/outline/align";
import { generateOutline, getOutline } from "@/core/outline/generate";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({
      outline: getOutline(id),
      alignment: alignmentForProject(id),
      project: { title: project.title, targetChapters: project.target_chapters },
    });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const result = await generateOutline(id);
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}
