import { deleteExtra, getExtra } from "@/core/extras/extras";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; extraId: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, extraId } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const extra = getExtra(id, extraId);
    if (!extra) return fail("NOT_FOUND", "番外不存在", 404);
    return ok({ extra });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id, extraId } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const deleted = deleteExtra(id, extraId);
    if (!deleted) return fail("NOT_FOUND", "番外不存在", 404);
    return ok({ deleted: true });
  } catch (e) {
    return handleError(e);
  }
}
