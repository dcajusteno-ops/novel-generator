import { verifyOutline } from "@/core/outline/verify";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 全书大纲核验：总纲结构 + 每卷与总纲对齐 + 章纲与伏笔/节拍对齐，一次跑完给总账。 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    return ok(verifyOutline(id));
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(req: Request, ctx: Ctx) {
  return GET(req, ctx);
}
