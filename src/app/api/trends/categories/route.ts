import { ensureMigrated } from "@/core/db/migrate.ts";
import { fetchFanqieCategories } from "@/core/trends/fanqie.ts";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 番茄小说的真实分类（6 小时缓存），给向导直接当题材选项 */
export async function GET(req: Request) {
  try {
    const db = ensureMigrated();
    const force = new URL(req.url).searchParams.get("force") === "1";
    const r = await fetchFanqieCategories(db, force);
    return ok({ ...r, source: "番茄小说排行榜（实时分类名，书名因字体加密不可用）" });
  } catch (e) {
    return fail("UPSTREAM", (e as Error).message, 502);
  }
}
