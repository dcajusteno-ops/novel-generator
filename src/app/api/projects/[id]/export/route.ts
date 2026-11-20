import { runExport, type ExportFormat } from "@/core/export/index";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<{ format?: ExportFormat }>(req);
    const format = (body.format ?? "md") as ExportFormat;
    if (!["md", "txt", "skill-bundle"].includes(format)) {
      return fail("INVALID", `不支持的格式：${format}`, 422);
    }
    const result = runExport(id, format);
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}
