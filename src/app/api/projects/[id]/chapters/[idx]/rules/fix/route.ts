import { fixChapterRuleIssues } from "@/core/audit/fix";
import { ensureMigrated } from "@/core/db/migrate";
import { findRunningJob } from "@/core/jobs/runner";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string; idx: string }> };

/** 一键修复本章的确定性规则冲突（数值/物品/任务/别名/倒计时），不整章重写 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const db = ensureMigrated();
    const ch = db
      .prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(id, chapterIdx) as unknown as { id: string } | undefined;
    if (!ch) return fail("NOT_FOUND", "这一章还没有正文", 404);

    const busy = findRunningJob(id, "audit") ?? findRunningJob(id, "audit.fix") ?? findRunningJob(id, "chapter");
    if (busy) return fail("BUSY", "已有生成/检测任务在运行，请等它结束再修", 409);

    const controller = new AbortController();
    const result = await fixChapterRuleIssues(
      id,
      chapterIdx,
      {
        signal: controller.signal,
        setProgress: () => {
          /* 单章同步修复，不发布任务进度 */
        },
      },
      db,
    );
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}
