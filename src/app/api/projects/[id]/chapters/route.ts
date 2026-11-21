import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

interface Row {
  chapter_idx: number;
  title: string | null;
  word_count: number;
  status: string;
  current_version: number;
  updated_at: number;
  settle_status: string | null;
}

/** 章节清单（轻量）：不返回正文，只给索引、字数、状态与结算状态。 */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    const project = getProject(id, db);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const url = new URL(req.url);
    const from = Math.max(1, Number(url.searchParams.get("from") ?? 1) || 1);
    const to = Math.max(from, Number(url.searchParams.get("to") ?? project.target_chapters) || project.target_chapters);
    const rows = db
      .prepare(
        `SELECT c.chapter_idx, c.title, c.word_count, c.status, c.current_version, c.updated_at,
                cs.status AS settle_status
         FROM chapter c
         LEFT JOIN chapter_settle cs ON cs.project_id = c.project_id AND cs.chapter_idx = c.chapter_idx
         WHERE c.project_id = ? AND c.chapter_idx BETWEEN ? AND ?
         ORDER BY c.chapter_idx`,
      )
      .all(id, from, to) as unknown as Row[];

    return ok({
      from,
      to,
      total: rows.length,
      chapters: rows.map((r) => ({
        chapterIdx: Number(r.chapter_idx),
        title: r.title,
        wordCount: Number(r.word_count),
        status: r.status,
        currentVersion: Number(r.current_version),
        settleStatus: r.settle_status,
        updatedAt: Number(r.updated_at),
      })),
    });
  } catch (e) {
    return handleError(e);
  }
}
