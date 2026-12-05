import { ensureMigrated } from "@/core/db/migrate";
import { retitleRange, type RetitleMode } from "@/core/chapters/title";
import { getProject } from "@/core/db/repos/project";
import { handleError, fail, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const MODES: RetitleMode[] = ["auto", "clean", "model"];

/**
 * 批量重构标题：一次处理一小批，返回 next 让前端接着调。
 * clean 模式不调模型，可以一次吃很多章；自动 / 模型模式默认一批 10 章。
 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    if (!getProject(id, db)) return fail("NOT_FOUND", "项目不存在", 404);

    const body = (await req.json().catch(() => ({}))) as {
      from?: number;
      to?: number;
      mode?: string;
      limit?: number;
    };
    const mode = (body.mode ?? "auto") as RetitleMode;
    if (!MODES.includes(mode)) return fail("INVALID", "mode 只能是 auto / clean / model", 422);
    const from = Number.isInteger(body.from) && body.from! >= 1 ? body.from! : 1;
    const to = Number.isInteger(body.to) && body.to! >= from ? body.to! : undefined;
    const limit = mode === "clean" ? 400 : Math.min(Math.max(body.limit ?? 10, 1), 30);

    const result = await retitleRange(id, { db, mode, from, to, limit });
    return ok({
      ...result,
      mode,
      from,
      to: to ?? null,
      renamed: result.results.length,
    });
  } catch (err) {
    return handleError(err);
  }
}
