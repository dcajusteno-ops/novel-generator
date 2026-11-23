import { getProject } from "@/core/db/repos/project";
import { exportKnowledge } from "@/core/knowledge/knowledge";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 导出知识库 JSON（可再导入到别的项目） */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ filename: `${project.title}-知识库.json`, bundle: exportKnowledge(id) });
  } catch (e) {
    return handleError(e);
  }
}
