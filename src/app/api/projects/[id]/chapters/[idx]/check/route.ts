import { auditAndStore } from "@/core/chapters/repair";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; idx: string }> };

/**
 * 对已落库的正文重跑全部门禁，并写入 chapter_quality。
 * 手工改稿、去 AI 味、章末结算之后都可以用，避免面板一直显示旧体检。
 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const db = ensureMigrated();
    const ch = db
      .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(id, chapterIdx) as unknown as { content: string } | undefined;
    if (!ch?.content) return fail("NOT_FOUND", "本章还没有正文", 404);

    const r = auditAndStore(id, chapterIdx, db);
    const m = r.metrics;

    return ok({
      metrics: { cjk: m.cjk, dialogRatio: m.dialogRatio, avgSentLen: m.avgSentLen, aiTotal: m.aiTotal },
      gates: r.gates,
      verdict: r.verdict.verdict,
      summary: `${m.cjk} 字 · 对话 ${(m.dialogRatio * 100).toFixed(0)}% · 句均 ${m.avgSentLen} · AI味 ${m.aiTotal}`,
    });
  } catch (e) {
    return handleError(e);
  }
}
