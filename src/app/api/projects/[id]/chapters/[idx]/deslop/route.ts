import { deslopChapter } from "@/core/chapters/deslop";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

type Ctx = { params: Promise<{ id: string; idx: string }> };

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);
    const body = await readJson<{ force?: boolean }>(req);
    const result = await deslopChapter(id, chapterIdx, undefined, { force: body.force });
    return ok({ result });
  } catch (e) {
    return handleError(e);
  }
}
