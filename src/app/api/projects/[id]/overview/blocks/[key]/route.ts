import { patchBlock } from "@/core/overview/generate";
import { BLOCK_KEYS, type BlockKey } from "@/core/overview/schemas";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; key: string }> };

interface Body {
  content?: unknown;
  status?: "edited" | "confirmed" | "draft";
}

export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id, key } = await ctx.params;
    if (!BLOCK_KEYS.includes(key as BlockKey)) {
      return fail("UNKNOWN_BLOCK", `未知的块：${key}`, 400);
    }
    const body = await readJson<Body>(req);
    if (body.content === undefined) return fail("INVALID", "缺少 content", 422);
    const state = patchBlock(id, key as BlockKey, body.content, body.status ?? "edited");
    return ok({ state });
  } catch (e) {
    return handleError(e);
  }
}
