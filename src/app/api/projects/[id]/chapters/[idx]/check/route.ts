import { auditChapterText } from "@/core/chapters/write";
import { ensureMigrated } from "@/core/db/migrate";
import { now, ulid } from "@/core/util/id";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; idx: string }> };

/**
 * 对已落库的正文重跑 12 条门禁，并写入 chapter_quality。
 * 手工改稿、去 AI 味之后都可以用，避免面板一直显示生成时的旧体检。
 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const db = ensureMigrated();
    const ch = db
      .prepare(`SELECT id, content, current_version FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(id, chapterIdx) as unknown as { id: string; content: string; current_version: number } | undefined;
    if (!ch?.content) return fail("NOT_FOUND", "本章还没有正文", 404);

    const r = auditChapterText(id, chapterIdx, ch.content, db);
    const m = r.metrics;
    db.prepare(
      `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'manual', ?)`,
    ).run(
      ulid(),
      id,
      ch.id,
      ch.current_version,
      JSON.stringify({
        cjk: m.cjk,
        paraCount: m.paraCount,
        dialogRatio: m.dialogRatio,
        dialogCharRatio: m.dialogCharRatio,
        avgSentLen: m.avgSentLen,
        aiTotal: m.aiTotal,
        aiHits: m.aiHits.slice(0, 10),
        explainHard: m.explainHard,
        longParagraphs: m.longParagraphs,
        tailSignals: m.tailSignals,
      }),
      JSON.stringify(r.gates),
      r.verdict.verdict,
      now(),
    );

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
