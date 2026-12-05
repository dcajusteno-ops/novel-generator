import { ensureMigrated } from "@/core/db/migrate";
import { analyzeSample, getSample } from "@/core/samples/store";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** 重新提炼画像（换了模型/之前失败时点一下） */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    if (!getSample(id, db)) return fail("NOT_FOUND", "样书不存在", 404);
    const sample = await analyzeSample(id, db);
    return ok({ sample });
  } catch (e) {
    return handleError(e);
  }
}
