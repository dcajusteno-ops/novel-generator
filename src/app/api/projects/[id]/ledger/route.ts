import { getLedger, isLedgerMetric } from "@/core/ledger/ledger";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 读取数值台账（不调用模型） */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const url = new URL(req.url);
    const raw = url.searchParams.get("metric") ?? "积分";
    const metric = isLedgerMetric(raw) ? raw : "积分";
    return ok(getLedger(id, metric));
  } catch (e) {
    return handleError(e);
  }
}
