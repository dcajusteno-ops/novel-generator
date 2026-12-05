import { ensureMigrated } from "@/core/db/migrate";
import { deleteSample, getSample } from "@/core/samples/store";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const sample = getSample(id, ensureMigrated());
    if (!sample) return fail("NOT_FOUND", "样书不存在", 404);
    return ok({ sample });
  } catch (e) {
    return handleError(e);
  }
}

/** 删除样书（绑定了它的作品同时解绑） */
export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    if (!getSample(id, db)) return fail("NOT_FOUND", "样书不存在", 404);
    deleteSample(id, db);
    return ok({ deleted: true, id });
  } catch (e) {
    return handleError(e);
  }
}
