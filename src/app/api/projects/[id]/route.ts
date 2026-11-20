import { ensureMigrated } from "@/core/db/migrate";
import { tx } from "@/core/db/tx";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * 删除项目。有外键的表由 ON DELETE CASCADE 处理；
 * 少数历史表（overview_block / opening_beat / chapter_summary / chapter_quality /
 * artifact_* / llm_call_log / prompt_snapshot）没有 project 外键，必须显式清掉。
 */
export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    if (!getProject(id, db)) return fail("NOT_FOUND", "项目不存在", 404);

    tx(db, () => {
      for (const table of [
        "chapter_summary",
        "chapter_quality",
        "overview_block",
        "opening_beat",
        "artifact_watch_hash",
        "artifact_dep",
        "llm_call_log",
        "prompt_snapshot",
        "search_doc",
      ]) {
        db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(id);
      }
      db.prepare(`DELETE FROM chapter_version WHERE chapter_id IN (SELECT id FROM chapter WHERE project_id = ?)`).run(id);
      db.prepare(`DELETE FROM project WHERE id = ?`).run(id);
    });

    return ok({ deleted: true, id });
  } catch (e) {
    return handleError(e);
  }
}
