import { ensureMigrated } from "@/core/db/migrate";
import {
  TermError,
  deleteTermRule,
  listTermRules,
  updateTermRule,
  type TermInput,
} from "@/core/chapters/termStore";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 单条名词替换规则：PATCH 修改，DELETE 删除。 */
export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const termId = Number(id);
    if (!Number.isInteger(termId)) return fail("BAD_ID", "规则编号不合法", 400);
    const body = await readJson<TermInput>(req);
    const db = ensureMigrated();
    const term = updateTermRule(termId, body, db);
    return ok({ term, terms: listTermRules(db, term.projectId) });
  } catch (e) {
    if (e instanceof TermError) return fail("TERM_INVALID", e.message, 400);
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const termId = Number(id);
    if (!Number.isInteger(termId)) return fail("BAD_ID", "规则编号不合法", 400);
    const db = ensureMigrated();
    const projectId = (db.prepare("SELECT project_id FROM term_rule WHERE id = ?").get(termId) as { project_id: string | null } | undefined)?.project_id ?? null;
    deleteTermRule(termId, db);
    return ok({ terms: listTermRules(db, projectId) });
  } catch (e) {
    if (e instanceof TermError) return fail("TERM_INVALID", e.message, 400);
    return handleError(e);
  }
}
