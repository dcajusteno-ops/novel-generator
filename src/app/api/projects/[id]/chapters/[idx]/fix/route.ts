import { reviseChapter } from "@/core/chapters/revise";
import { refreshChapterDerived } from "@/core/chapters/derive";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string; idx: string }> };

interface Body {
  instruction?: string;
  gateKeys?: string[];
}

/** 按质量建议修改：只修失败项，结果保存为新版本 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const body = await readJson<Body>(req);
    const result = await reviseChapter(id, chapterIdx, {
      instruction: body.instruction,
      gateKeys: Array.isArray(body.gateKeys) ? body.gateKeys.filter((k) => typeof k === "string") : undefined,
    });
    // 修订改写了正文：摘要、状态卡、台账缓存、FTS 索引都要跟着换，否则下一章读旧事实
    await refreshChapterDerived(id, chapterIdx);
    return ok({ result });
  } catch (e) {
    return handleError(e);
  }
}
