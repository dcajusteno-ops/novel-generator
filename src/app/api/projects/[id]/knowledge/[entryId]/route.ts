import { getProject } from "@/core/db/repos/project";
import { deleteEntry, getEntryDetail, updateEntry } from "@/core/knowledge/knowledge";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; entryId: string }> };

/** 词条详情：词条 + 双向关系 + 章节引用 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, entryId } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const detail = getEntryDetail(id, entryId);
    if (!detail) return fail("NOT_FOUND", "词条不存在", 404);
    return ok(detail);
  } catch (e) {
    return handleError(e);
  }
}

/** 更新词条（只传要改的字段） */
export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id, entryId } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<Record<string, unknown>>(req);
    const patch: Record<string, unknown> = {};
    for (const key of ["kind", "name", "summary", "detail", "status"] as const) {
      if (typeof body[key] === "string") patch[key] = body[key];
    }
    for (const key of ["aliases", "tags"] as const) {
      if (Array.isArray(body[key])) patch[key] = (body[key] as unknown[]).map(String);
    }
    for (const key of ["importance", "firstChapter"] as const) {
      if (body[key] !== undefined) patch[key] = body[key] == null ? null : Number(body[key]);
    }
    if (body.locked !== undefined) patch.locked = Boolean(body.locked);
    const r = updateEntry(id, entryId, patch);
    return ok(r);
  } catch (e) {
    return handleError(e);
  }
}

/** 删除词条（同时删关系与引用） */
export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id, entryId } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const removed = deleteEntry(id, entryId);
    if (!removed) return fail("NOT_FOUND", "词条不存在", 404);
    return ok({ removed: true });
  } catch (e) {
    return handleError(e);
  }
}
