import { getProject } from "@/core/db/repos/project";
import { addRelation, removeRelation } from "@/core/knowledge/knowledge";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 新增/更新关系 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ fromId?: string; toId?: string; kind?: string; note?: string }>(req);
    const rel = addRelation(id, {
      fromId: String(body.fromId ?? ""),
      toId: String(body.toId ?? ""),
      kind: String(body.kind ?? "other"),
      note: body.note ?? "",
    });
    return ok(rel);
  } catch (e) {
    return handleError(e);
  }
}

/** 删除关系：?relationId=... */
export async function DELETE(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const relationId = new URL(req.url).searchParams.get("relationId") ?? "";
    if (!relationId) return fail("BAD_REQUEST", "缺少 relationId", 400);
    return ok({ removed: removeRelation(id, relationId) });
  } catch (e) {
    return handleError(e);
  }
}
