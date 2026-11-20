import { applyLedgerFixes, isLedgerMetric } from "@/core/ledger/ledger";
import { findRunningJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

type Ctx = { params: Promise<{ id: string }> };

/** 按台账修正余额数字：只做精确文本替换，不调用模型 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const busy =
      findRunningJob(id, "ledger.extract") ??
      findRunningJob(id, "audit") ??
      findRunningJob(id, "audit.fix") ??
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter");
    if (busy) return fail("BUSY", "有任务正在修改/检测正文，等它完成后再按台账修正", 409);

    const body = await readJson<{ metric?: string; chapters?: number[] }>(req);
    const raw = body.metric ?? "积分";
    if (!isLedgerMetric(raw)) return fail("BAD_REQUEST", "未知指标", 400);
    const chapters = Array.isArray(body.chapters)
      ? body.chapters.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n > 0)
      : undefined;

    return ok(applyLedgerFixes(id, raw, chapters));
  } catch (e) {
    return handleError(e);
  }
}
