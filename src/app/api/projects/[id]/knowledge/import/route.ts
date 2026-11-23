import { getProject } from "@/core/db/repos/project";
import { importKnowledge, type KbExportBundle } from "@/core/knowledge/knowledge";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** 导入知识库 JSON（同名合并，不覆盖已锁定词条） */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ bundle?: KbExportBundle }>(req);
    if (!body.bundle) return fail("BAD_REQUEST", "缺少 bundle", 400);
    return ok(importKnowledge(id, body.bundle));
  } catch (e) {
    return handleError(e);
  }
}
