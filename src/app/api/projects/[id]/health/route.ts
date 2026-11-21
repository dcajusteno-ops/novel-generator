import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { getAuditReport } from "@/core/audit/audit";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 整本连续性健康：工作台侧栏卡片，只读聚合，不调模型 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const db = ensureMigrated();
    const body = db
      .prepare(
        `SELECT COUNT(*) AS chapters, COALESCE(SUM(word_count), 0) AS words
           FROM chapter WHERE project_id = ? AND word_count > 300`,
      )
      .get(id) as unknown as { chapters: number; words: number };

    const settleRows = db
      .prepare(
        `SELECT s.status, COUNT(*) AS c, MAX(s.updated_at) AS last_at
           FROM chapter_settle s
           JOIN chapter ch ON ch.project_id = s.project_id AND ch.chapter_idx = s.chapter_idx
          WHERE s.project_id = ? AND ch.word_count > 300
          GROUP BY s.status`,
      )
      .all(id) as unknown as { status: string; c: number; last_at: number | null }[];

    const settle = { pending: 0, clean: 0, settled: 0, unresolved: 0, skipped: 0, unsettled: 0, lastAt: 0 };
    for (const r of settleRows) {
      if (r.status === "unresolved") settle.unresolved += r.c;
      else if (r.status === "clean") settle.clean += r.c;
      else if (r.status === "settled") settle.settled += r.c;
      else if (r.status === "skipped") settle.skipped += r.c;
      settle.lastAt = Math.max(settle.lastAt, r.last_at ?? 0);
    }
    // 「待处理」只算 unresolved（批量接口实际会重跑的）；没结算过的章单独记为 unsettled
    settle.pending = settle.unresolved;
    settle.unsettled = Math.max(0, body.chapters - settleRows.reduce((n, r) => n + r.c, 0));

    const report = getAuditReport(id, db);
    const contracts = db
      .prepare(
        `SELECT scope,
                SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
                SUM(CASE WHEN status = 'stale' THEN 1 ELSE 0 END) AS stale,
                COUNT(*) AS total
           FROM outline_contract WHERE project_id = ?
          GROUP BY scope`,
      )
      .all(id) as unknown as { scope: string; errors: number; stale: number; total: number }[];
    const contractOf = (scope: string) => contracts.find((c) => c.scope === scope) ?? { errors: 0, stale: 0, total: 0 };

    const labels = db
      .prepare(`SELECT COUNT(*) AS c FROM chapter WHERE project_id = ? AND status = 'needs_review' AND word_count > 300`)
      .get(id) as unknown as { c: number };

    return ok({
      chapters: body.chapters,
      words: body.words,
      settle,
      audit: report
        ? {
            errors: report.summary.errors,
            warnings: report.summary.warnings,
            unverified: report.stats?.unverified ?? 0,
            at: report.createdAt ?? 0,
          }
        : null,
      contracts: {
        book: contractOf("book"),
        volume: contractOf("volume"),
        chapter: contractOf("chapter"),
      },
      needsReview: labels.c,
    });
  } catch (e) {
    return handleError(e);
  }
}
