import { ensureMigrated } from "@/core/db/migrate";
import { retitleChapter, type RetitleMode } from "@/core/chapters/title";
import { handleError, fail, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; idx: string }> };

const MODES: RetitleMode[] = ["auto", "clean", "model"];

/** 重构单章标题：优先让模型起一个短标题，模型没配就按规则清洗章纲。 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const body = (await req.json().catch(() => ({}))) as { mode?: string };
    const mode = (body.mode ?? "auto") as RetitleMode;
    if (!MODES.includes(mode)) return fail("INVALID", "mode 只能是 auto / clean / model", 422);

    const result = await retitleChapter(id, chapterIdx, { db: ensureMigrated(), mode });
    return ok(result);
  } catch (err) {
    const message = (err as Error).message ?? "";
    if (/还没有正文/.test(message)) return fail("NOT_FOUND", message, 404);
    return handleError(err);
  }
}
