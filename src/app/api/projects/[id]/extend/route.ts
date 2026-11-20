import { extendChapters } from "@/core/outline/extend";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** 追加章节：把目标章数往后延，并为新增区间补卷骨架 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<{ addChapters?: number }>(req);
    const add = Math.floor(Number(body.addChapters ?? 0));
    if (!Number.isFinite(add) || add < 1) return fail("INVALID", "请填写要追加的章节数", 422);
    if (add > 120) return fail("INVALID", "一次最多追加 120 章", 422);

    return ok(await extendChapters(id, add));
  } catch (e) {
    return handleError(e);
  }
}
