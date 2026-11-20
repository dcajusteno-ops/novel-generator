import { generateOverview, getOverview } from "@/core/overview/generate";
import { BLOCK_KEYS, type BlockKey } from "@/core/overview/schemas";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; key: string }> };

export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, key } = await ctx.params;
    if (!BLOCK_KEYS.includes(key as BlockKey)) {
      return fail("UNKNOWN_BLOCK", `未知的块：${key}`, 400);
    }
    await generateOverview(id, { keys: [key as BlockKey] });
    return ok({ state: getOverview(id) });
  } catch (e) {
    return handleError(e);
  }
}
