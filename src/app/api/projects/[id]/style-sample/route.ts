import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { bindSampleToProject, getSample, projectStyleSample } from "@/core/samples/store";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 当前作品绑定的样书与画像 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    if (!getProject(id, db)) return fail("NOT_FOUND", "项目不存在", 404);
    const found = projectStyleSample(id, db);
    return ok({
      sampleId: found?.sample.id ?? null,
      sample: found ? { id: found.sample.id, title: found.sample.title } : null,
      profile: found?.profile ?? null,
    });
  } catch (e) {
    return handleError(e);
  }
}

/** 绑定样书：{ sampleId } 或 { sampleId: null } 解绑 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    if (!getProject(id, db)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ sampleId?: string | null }>(req);
    const sampleId = body.sampleId === null ? null : body.sampleId?.trim();
    if (sampleId === undefined) return fail("BAD_INPUT", "给 sampleId（null 表示解绑）");
    if (sampleId && !getSample(sampleId, db)) return fail("NOT_FOUND", "样书不存在", 404);
    bindSampleToProject(id, sampleId ?? null, db);
    const found = projectStyleSample(id, db);
    return ok({ sampleId: found?.sample.id ?? null, profile: found?.profile ?? null });
  } catch (e) {
    return handleError(e);
  }
}
