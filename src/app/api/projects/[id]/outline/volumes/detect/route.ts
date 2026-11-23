import { detectVolumeDeviations } from "@/core/outline/volumeFix.ts";
import { getProject } from "@/core/db/repos/project.ts";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Params {
  params: Promise<{ id: string }>;
}

/** 只读检测：列出每卷偏差，并按「能否自动修」分类。 */
export async function GET(_req: Request, { params }: Params) {
  try {
    const { id } = await params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok(detectVolumeDeviations(id));
  } catch (err) {
    return handleError(err);
  }
}

export async function POST(req: Request, ctx: Params) {
  return GET(req, ctx);
}
