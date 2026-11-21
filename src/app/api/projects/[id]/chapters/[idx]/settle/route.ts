import { collectSettleDrift, getSettleHistory, getSettleResult, settleChapter } from "@/core/chapters/settle";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string; idx: string }> };

/** 只读：上次结算结果 + 当前实时偏差（不调模型） */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const db = ensureMigrated();
    const ch = db
      .prepare(`SELECT id, word_count FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(id, chapterIdx) as unknown as { id: string; word_count: number } | undefined;
    if (!ch) return fail("NOT_FOUND", "本章还没有正文", 404);

    return ok({
      settle: getSettleResult(id, chapterIdx, db),
      drift: collectSettleDrift(id, chapterIdx, db).map((d) => ({ kind: d.kind, message: d.message })),
      history: getSettleHistory(id, chapterIdx, db),
    });
  } catch (e) {
    return handleError(e);
  }
}

/** 手动结算：抽状态卡 → 对账 → 必要时补写一次 → 复抽确认；对不平自动回滚 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const db = ensureMigrated();
    const ch = db
      .prepare(`SELECT id, word_count FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(id, chapterIdx) as unknown as { id: string; word_count: number } | undefined;
    if (!ch || ch.word_count < 200) return fail("NOT_FOUND", "本章正文太短，暂不能结算", 404);

    const result = await settleChapter(id, chapterIdx, {}, db);
    return ok({ result });
  } catch (e) {
    return handleError(e);
  }
}
