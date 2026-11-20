import { extractCanon } from "@/core/opening/extractCanon";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const body = await readJson<{ chapters?: number[] }>(req);
    const chapters = body.chapters?.length ? body.chapters : [1, 2, 3];
    const result = await extractCanon(id, chapters);
    return ok({
      constraints: result.constraints,
      droppedQuotes: result.droppedQuotes,
      revision: result.revision,
      payload: result.payload,
    });
  } catch (e) {
    return handleError(e);
  }
}
