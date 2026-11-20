import { getPlan } from "@/core/opening/plan";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const db = ensureMigrated();
    const chapters = db
      .prepare(
        `SELECT chapter_idx, title, word_count, status
           FROM chapter WHERE project_id = ? AND chapter_idx <= 3 ORDER BY chapter_idx`,
      )
      .all(id) as unknown as { chapter_idx: number; title: string; word_count: number; status: string }[];

    const canonRow = db
      .prepare(`SELECT revision, chapter_count, created_at FROM opening_canon WHERE project_id = ? ORDER BY revision DESC LIMIT 1`)
      .get(id) as unknown as { revision: number; chapter_count: number; created_at: number } | undefined;
    const constraintCount = (
      db
        .prepare(`SELECT count(*) AS n FROM canon_constraint WHERE project_id = ? AND source = 'opening_text'`)
        .get(id) as unknown as { n: number }
    ).n;

    return ok({
      plan: getPlan(id),
      project: { id: project.id, title: project.title, phase: project.phase },
      chapters: chapters.map((c) => ({
        chapterIdx: c.chapter_idx,
        title: c.title,
        wordCount: c.word_count,
        status: c.status,
      })),
      canon: canonRow
        ? { revision: canonRow.revision, chapterCount: canonRow.chapter_count, constraints: constraintCount }
        : null,
    });
  } catch (e) {
    return handleError(e);
  }
}
