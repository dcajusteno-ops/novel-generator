import { ensureBrief, patchBrief, toBriefData, briefMissing } from "@/core/db/repos/brief";
import { getProject, patchProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const row = ensureBrief(id);
    const data = toBriefData(row);
    return ok({
      brief: data,
      missing: briefMissing(data),
      project: { id: project.id, title: project.title, phase: project.phase },
    });
  } catch (e) {
    return handleError(e);
  }
}

export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const patch = await readJson<Record<string, unknown>>(req);
    if (project.phase !== "setup") {
      return fail("LOCKED", "立项已确认，如需修改请先点「重新立项」", 409);
    }
    // 作品名属于 project 表，不在 brief 白名单里；向导里改名时一并保存
    const nextTitle = typeof patch.title === "string" ? patch.title.trim() : "";
    if (nextTitle) patchProject(id, { title: nextTitle });
    const row = patchBrief(id, patch);
    const data = toBriefData(row);
    return ok({ brief: data, missing: briefMissing(data) });
  } catch (e) {
    return handleError(e);
  }
}
