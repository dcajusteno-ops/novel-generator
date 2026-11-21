import { ensureMigrated } from "@/core/db/migrate";
import { tx } from "@/core/db/tx";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 项目摘要：阶段、章节数、字数、卷数。给外部脚本/前端拉取，不需要先列全部项目。 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    const project = getProject(id, db);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const counts = db
      .prepare(
        `SELECT COUNT(*) AS chapters,
                COALESCE(SUM(word_count), 0) AS words,
                SUM(CASE WHEN word_count > 300 THEN 1 ELSE 0 END) AS written,
                SUM(CASE WHEN status = 'needs_review' THEN 1 ELSE 0 END) AS needsReview
         FROM chapter WHERE project_id = ?`,
      )
      .get(id) as { chapters: number; words: number; written: number; needsReview: number };
    const volumes = db.prepare(`SELECT COUNT(*) AS n FROM outline_volume WHERE project_id = ?`).get(id) as {
      n: number;
    };
    return ok({
      project,
      counts: {
        chapters: Number(counts.chapters ?? 0),
        written: Number(counts.written ?? 0),
        words: Number(counts.words ?? 0),
        needsReview: Number(counts.needsReview ?? 0),
        volumes: Number(volumes.n ?? 0),
      },
    });
  } catch (e) {
    return handleError(e);
  }
}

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
      const tasks = db
        .prepare(`SELECT id FROM generation_task WHERE project_id = ?`)
        .all(id) as unknown as { id: string }[];
      for (const key of [`audit_report:${id}`, `audit_ignored:${id}`, `writing_goal:${id}`]) {
        db.prepare(`DELETE FROM app_config WHERE key = ?`).run(key);
      }
      for (const t of tasks) db.prepare(`DELETE FROM app_config WHERE key = ?`).run(`job_cancel:${t.id}`);
      db.prepare(`DELETE FROM project WHERE id = ?`).run(id);
      db.prepare(
        `DELETE FROM app_config
          WHERE key LIKE 'job_cancel:%'
            AND substr(key, 12) NOT IN (SELECT id FROM generation_task)`,
      ).run();
    });

    return ok({ deleted: true, id });
  } catch (e) {
    return handleError(e);
  }
}
