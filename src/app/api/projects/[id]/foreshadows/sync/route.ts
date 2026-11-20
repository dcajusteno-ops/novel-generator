import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { syncForeshadowStatus } from "@/core/outline/foreshadowSync";
import { refreshLocalAuditIssues } from "@/core/audit/audit";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * 按章纲的 foreshadow_ops 回放伏笔状态，并只重算本地结构问题（不调模型）。
 * 用于修掉「明明回收了却报到期未回收」的假阳性，几秒钟出结果。
 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const db = ensureMigrated();

    const sync = syncForeshadowStatus(id, { db });
    const local = refreshLocalAuditIssues(id, db);
    return ok({
      sync,
      local: local ? { removed: local.removed, added: local.added } : null,
      summary: local?.report.summary ?? null,
    });
  } catch (e) {
    return handleError(e);
  }
}
