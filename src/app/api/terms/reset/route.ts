import { ensureMigrated } from "@/core/db/migrate";
import { TermError, listTermRules, resetTermRules } from "@/core/chapters/termStore";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 恢复默认词表：
 * - `{ mode: "builtin" }` 只重建内置规则，自定义规则保留；
 * - `{ mode: "all" }` 清空整张表，只留内置默认表。
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<{ mode?: string; projectId?: string | null }>(req);
    const mode = body.mode === "all" ? "all" : "builtin";
    const projectId = body.projectId?.trim() || null;
    const db = ensureMigrated();
    resetTermRules(mode, db, projectId);
    return ok({ mode, project: projectId, terms: listTermRules(db, projectId) });
  } catch (e) {
    if (e instanceof TermError) return fail("TERM_INVALID", e.message, 400);
    return handleError(e);
  }
}
