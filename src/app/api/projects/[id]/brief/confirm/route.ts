import { confirmBrief, toBriefData } from "@/core/db/repos/brief";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const row = confirmBrief(id);
    return ok({
      brief: toBriefData(row),
      next: { phase: "overview", href: `/projects/${id}/overview` },
    });
  } catch (e) {
    return handleError(e);
  }
}
