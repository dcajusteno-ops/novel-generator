import { getProject } from "@/core/db/repos/project";
import { detectConflicts, knowledgeStats, scanMentions, syncKnowledge } from "@/core/knowledge/knowledge";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** 维护：action=sync 从既有设定同步词条；action=scan 扫正文出现位置。都不调模型。 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ action?: string }>(req);
    const action = body.action === "scan" ? "scan" : "sync";
    const result = action === "scan" ? scanMentions(id) : syncKnowledge(id);
    return ok({ action, result, stats: knowledgeStats(id), conflicts: detectConflicts(id) });
  } catch (e) {
    return handleError(e);
  }
}
