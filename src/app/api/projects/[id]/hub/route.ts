import { computeStages, completeness, nextAction } from "@/core/stages/state";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { getCoverMeta } from "@/core/cover/cover";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const stages = computeStages(id);
    const db = ensureMigrated();
    const written = db
      .prepare(
        `SELECT chapter_idx, word_count, status, updated_at
           FROM chapter WHERE project_id = ? AND word_count > 300
          ORDER BY chapter_idx DESC LIMIT 10`,
      )
      .all(id) as unknown as { chapter_idx: number; word_count: number; status: string; updated_at: number }[];
    const writtenCount = (
      db.prepare(`SELECT count(*) AS c FROM chapter WHERE project_id = ? AND word_count > 300`).get(id) as unknown as {
        c: number;
      }
    ).c;
    const writtenIdx = new Set(
      (
        db.prepare(`SELECT chapter_idx FROM chapter WHERE project_id = ? AND word_count > 300`).all(id) as unknown as {
          chapter_idx: number;
        }[]
      ).map((r) => r.chapter_idx),
    );
    let nextChapterIdx = 1;
    while (nextChapterIdx <= project.target_chapters && writtenIdx.has(nextChapterIdx)) nextChapterIdx++;
    const cover = getCoverMeta(project.id);

    return ok({
      project: {
        id: project.id,
        title: project.title,
        channel: project.channel,
        genre: project.genre,
        targetChapters: project.target_chapters,
        chapterWords: project.chapter_words,
        phase: project.phase,
      },
      stages,
      completeness: completeness(stages),
      next: nextAction(stages),
      written: written.map((w) => ({
        chapterIdx: w.chapter_idx,
        wordCount: w.word_count,
        status: w.status,
        updatedAt: w.updated_at,
      })),
      writtenCount,
      nextChapterIdx,
      coverVersion: cover.version,
      coverPrompt: cover.prompt ?? null,
      coverProvider: cover.provider ?? null,
      coverModel: cover.model ?? null,
      coverStyle: cover.stylePreset ?? "anime",
      coverComposition: cover.composition ?? "typographic",
    });
  } catch (e) {
    return handleError(e);
  }
}
