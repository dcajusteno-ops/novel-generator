import { rebuildNumberChain, rebalanceVolumeNumbers } from "@/core/outline/rebalance.ts";
import { refreshContracts } from "@/core/outline/contractRefresh.ts";
import { ensureMigrated } from "@/core/db/migrate.ts";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * 一键重算数值链：卷初接上一卷卷末，卷末由本卷收支算出来，
 * 顺带夹掉倒计时倒流 / 阶位倒退 / 越界章号，然后重新校验一遍契约。
 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    if (!db.prepare("SELECT 1 AS ok FROM project WHERE id = ?").get(id)) return fail("NOT_FOUND", "项目不存在", 404);
    // includeChapters：连章纲里的每章数值一起按同一张收支计划推平（卷纲与章纲不再打架）
    const body = await readJson<{ includeChapters?: boolean }>(req).catch(() => ({}) as { includeChapters?: boolean });
    if (body.includeChapters) {
      const rebuild = rebuildNumberChain(id, db);
      refreshContracts(id, db);
      return ok({ rebuild });
    }
    const rebalance = rebalanceVolumeNumbers(id, db);
    refreshContracts(id, db);
    return ok({ rebalance });
  } catch (err) {
    return handleError(err);
  }
}
