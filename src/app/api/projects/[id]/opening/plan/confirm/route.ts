import { confirmPlan } from "@/core/opening/plan";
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
    const plan = confirmPlan(id);
    return ok({ plan, next: { href: `/projects/${id}/opening` } });
  } catch (e) {
    return handleError(e);
  }
}
