import { buildChapterContext } from "@/core/context/chapterContext";
import { handleError, fail, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; idx: string }> };

/**
 * 上下文预览：只组装、不调模型。
 * 让用户看见 AI 写这一章时到底读了什么、每一段占多少 token、缺了哪些素材。
 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const built = await buildChapterContext(id, chapterIdx);
    return ok({
      segments: built.segments,
      estTokens: built.estTokens,
      missing: built.missing,
      system: built.system,
      user: built.user,
    });
  } catch (e) {
    return handleError(e);
  }
}
