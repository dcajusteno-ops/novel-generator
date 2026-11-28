import { ensureMigrated } from "@/core/db/migrate";
import { TermError, listTermRules, overrideForProject } from "@/core/chapters/termStore";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 给某一本书建一条覆盖规则：复制某条全局规则，改成这本书专属的叫法。
 * 其它书不受影响；删除这条覆盖就恢复用全局的。
 * body: { globalId, projectId, target?, enabled?, tag? }
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<{ globalId?: number; projectId?: string; target?: string; enabled?: boolean; tag?: string }>(req);
    const globalId = Number(body.globalId);
    const projectId = String(body.projectId ?? "").trim();
    if (!Number.isInteger(globalId)) return fail("BAD_ID", "globalId 不合法", 400);
    if (!projectId) return fail("BAD_PROJECT", "缺少 projectId", 400);
    const db = ensureMigrated();
    const term = overrideForProject(
      globalId,
      projectId,
      { target: body.target, enabled: body.enabled, tag: body.tag },
      db,
    );
    return ok({ term, terms: listTermRules(db, projectId) });
  } catch (e) {
    if (e instanceof TermError) return fail("TERM_INVALID", e.message, 400);
    return handleError(e);
  }
}
