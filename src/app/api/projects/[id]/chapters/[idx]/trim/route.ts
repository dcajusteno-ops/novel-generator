import { ensureMigrated } from "@/core/db/migrate";
import { findRunningJob } from "@/core/jobs/runner";
import { trimChapterToBudget } from "@/core/chapters/trim";
import { handleError, fail, ok } from "@/server/http";

export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string; idx: string }> };

/**
 * 手动把一章压缩回预算。
 *
 * 只做「模型整章压缩 + 程序校验」：不截断、不删段；压缩后数字和专名一个不能少，
 * 结尾必须有收束句。达不到要求就原样返回失败原因，让作者决定是否保留。
 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("BAD_CHAPTER", "章节号不合法");
    const db = ensureMigrated();
    if (findRunningJob(id, "chapter")) return fail("BUSY", "正文正在生成，等这次任务结束后再压缩", 409);

    const out = await trimChapterToBudget(id, chapterIdx, { persist: true, note: "手动压缩到预算" }, db);
    return ok(out);
  } catch (e) {
    return handleError(e);
  }
}
