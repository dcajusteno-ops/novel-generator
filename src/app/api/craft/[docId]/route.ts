import { craftDb, deleteCraftDoc, getCraftDoc, updateCraftDoc, type CraftDocInput } from "@/core/craft/store";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ docId: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { docId } = await ctx.params;
    const doc = getCraftDoc(craftDb(), docId);
    if (!doc) return fail("NOT_FOUND", "知识条目不存在", 404);
    return ok({ doc });
  } catch (e) {
    return handleError(e);
  }
}

export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { docId } = await ctx.params;
    const body = await readJson<Record<string, unknown>>(req);
    const patch: Partial<CraftDocInput> = {};
    for (const key of ["title", "summary", "body", "channel", "genre", "stage", "kind", "status", "source", "sourceRef"] as const) {
      if (typeof body[key] === "string") (patch as Record<string, unknown>)[key] = body[key];
    }
    if (Array.isArray(body.tags)) patch.tags = (body.tags as unknown[]).map(String);
    else if (typeof body.tags === "string") patch.tags = body.tags;
    if (body.importance !== undefined) patch.importance = Number(body.importance);
    if (body.locked !== undefined) patch.locked = Boolean(body.locked);
    const doc = updateCraftDoc(craftDb(), docId, patch);
    return ok({ doc });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { docId } = await ctx.params;
    deleteCraftDoc(craftDb(), docId);
    return ok({ removed: true });
  } catch (e) {
    return handleError(e);
  }
}
