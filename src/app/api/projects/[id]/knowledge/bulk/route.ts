import { confirmEntries } from "@/core/knowledge/knowledge.ts";
import { ensureMigrated } from "@/core/db/migrate.ts";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    const body = (await readJson<{ action?: string; ids?: string[] }>(req)) ?? {};
    const action = body.action ?? "confirm";
    if (action !== "confirm") return fail("BAD_REQUEST", "未知的批量操作");
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
    const res = confirmEntries(id, db, ids);
    return ok(res);
  } catch (err) {
    return handleError(err);
  }
}
