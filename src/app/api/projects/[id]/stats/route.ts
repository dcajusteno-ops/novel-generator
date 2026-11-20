import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { getWritingGoal } from "@/core/goals/store";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 全书字数统计：工作台侧栏 / 顶部实时轮询这个接口 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const db = ensureMigrated();
    const total = db
      .prepare(
        `SELECT COALESCE(SUM(word_count), 0) AS words,
                COALESCE(SUM(CASE WHEN word_count > 300 THEN 1 ELSE 0 END), 0) AS chapters,
                MAX(updated_at) AS updated_at
           FROM chapter WHERE project_id = ?`,
      )
      .get(id) as unknown as { words: number; chapters: number; updated_at: number | null };

    const volumes = db
      .prepare(
        `SELECT v.idx, v.title, v.from_chapter, v.to_chapter,
                (SELECT COALESCE(SUM(c.word_count), 0)
                   FROM chapter c
                  WHERE c.project_id = v.project_id
                    AND c.chapter_idx BETWEEN v.from_chapter AND v.to_chapter) AS words
           FROM outline_volume v
          WHERE v.project_id = ?
          ORDER BY v.idx`,
      )
      .all(id) as unknown as { idx: number; title: string; from_chapter: number; to_chapter: number; words: number }[];

    return ok({
      totalWords: total.words,
      writtenChapters: total.chapters,
      targetChapters: project.target_chapters,
      chapterWords: project.chapter_words,
      targetWords: project.target_chapters * project.chapter_words,
      wordGoal: getWritingGoal(id, db)?.targetWords ?? 0,
      updatedAt: total.updated_at,
      volumes: volumes.map((v) => ({
        idx: v.idx,
        title: v.title,
        from: v.from_chapter,
        to: v.to_chapter,
        words: v.words,
      })),
    });
  } catch (e) {
    return handleError(e);
  }
}
