import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; idx: string }> };

interface Row {
  chapter_idx: number;
  title: string | null;
  content: string;
  word_count: number;
  status: string;
  current_version: number;
  updated_at: number;
}

/** 阅读器专用：只取一章正文，不带大纲/摘要/质检等重查询。 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const db = ensureMigrated();
    const project = getProject(id, db);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const row = db
      .prepare(
        `SELECT chapter_idx, title, content, word_count, status, current_version, updated_at
         FROM chapter WHERE project_id = ? AND chapter_idx = ?`,
      )
      .get(id, chapterIdx) as unknown as Row | undefined;
    if (!row) return fail("NOT_FOUND", "这一章还没有正文", 404);

    return ok({
      project: { id: project.id, title: project.title },
      chapter: {
        chapterIdx: Number(row.chapter_idx),
        title: row.title,
        content: row.content ?? "",
        wordCount: Number(row.word_count),
        status: row.status,
        version: Number(row.current_version),
        updatedAt: Number(row.updated_at),
      },
    });
  } catch (e) {
    return handleError(e);
  }
}
