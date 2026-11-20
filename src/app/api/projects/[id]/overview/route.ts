import { getOverview, generateOverview } from "@/core/overview/generate";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";
import { sseResponse } from "@/server/sse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ state: getOverview(id), title: project.title, phase: project.phase });
  } catch (e) {
    return handleError(e);
  }
}

interface GenBody {
  batches?: string[];
  onlyMissing?: boolean;
}

export async function POST(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<GenBody>(req);

    const wantStream = (req.headers.get("accept") ?? "").includes("text/event-stream");
    if (!wantStream) {
      const state = await generateOverview(id, {
        batches: body.batches,
        onlyMissing: body.onlyMissing,
      });
      return ok({ state });
    }

    return sseResponse(async (emit) => {
      await generateOverview(
        id,
        {
          batches: body.batches,
          onlyMissing: body.onlyMissing,
          onEvent: (e) => emit(e.type, e),
        },
        undefined,
      );
      emit("state", getOverview(id));
    });
  } catch (e) {
    return handleError(e);
  }
}
