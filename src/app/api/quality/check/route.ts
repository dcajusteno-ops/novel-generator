import { computeMetrics, summarize } from "@/core/quality/metrics";
import { evaluateGates, judge } from "@/core/quality/gates";
import { buildGateContext } from "@/core/quality/context";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Body {
  text: string;
  projectId?: string;
  chapterIdx?: number;
}

/**
 * 纯规则质检：不调模型、零成本。
 * 给编辑器实时反馈、给 MCP 的 novel_check_chapter、给生成后的自动判定，
 * 全都走这一个入口，保证口径只有一份。
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Body>(req);
    if (typeof body.text !== "string" || body.text.trim().length === 0) {
      return fail("EMPTY", "text 不能为空", 422);
    }

    const merged = computeMetrics(body.text);
    const ctx =
      body.projectId != null
        ? buildGateContext(body.projectId, body.chapterIdx, undefined, { text: body.text })
        : { intensity: "strong" as const };

    const results = evaluateGates(merged, ctx);
    const v = judge(results);

    return ok({
      summary: summarize(merged),
      metrics: {
        cjk: merged.cjk,
        platformChars: merged.platformChars,
        paraCount: merged.paraCount,
        avgParaLen: merged.avgParaLen,
        dialogRatio: merged.dialogRatio,
        dialogParagraphs: merged.dialogParagraphs,
        avgSentLen: merged.avgSentLen,
        maxSentLen: merged.maxSentLen,
        aiTotal: merged.aiTotal,
        aiHits: merged.aiHits.slice(0, 12),
        explainHard: merged.explainHard,
        explainSoft: merged.explainSoft,
        filler: merged.filler.slice(0, 8),
        longParagraphs: merged.longParagraphs,
        tailSignals: merged.tailSignals,
        tail: merged.tail.slice(-120),
      },
      gate: { verdict: v.verdict, results, errorCount: v.errors.length, warnCount: v.warns.length },
    });
  } catch (e) {
    return handleError(e);
  }
}
