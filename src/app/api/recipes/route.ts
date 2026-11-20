import { listRecipes, seedRecipes } from "@/core/recipes/seed";
import { BUILTIN_RECIPES } from "@/core/recipes/builtin";
import { handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    // 幂等灌入：新库第一次打开就能拿到 chips，不必等建项目
    seedRecipes();
    const url = new URL(req.url);
    const channel = url.searchParams.get("channel") ?? undefined;
    const genre = url.searchParams.get("genre") ?? undefined;
    const rows = listRecipes(undefined, { channel, genre });
    const items = rows.map((r) => ({
      id: r.id,
      channel: r.channel,
      genre: r.genre,
      subGenre: r.sub_genre,
      label: r.label,
      why: r.why,
      payload: JSON.parse(r.payload_json) as (typeof BUILTIN_RECIPES)[number],
    }));
    return ok({ items });
  } catch (e) {
    return handleError(e);
  }
}
