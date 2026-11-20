import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const keyOf = (id: string) => `ledger_auto:${id}`;

/** 批量写作后是否自动抽取新章台账（默认开） */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const db = ensureMigrated();
    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = ?`).get(keyOf(id)) as unknown as
      | { value_json: string }
      | undefined;
    return ok({ enabled: row?.value_json !== "off" });
  } catch (e) {
    return handleError(e);
  }
}

export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ enabled?: boolean }>(req);
    const enabled = body.enabled !== false;
    const db = ensureMigrated();
    db.prepare(
      `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(keyOf(id), enabled ? "on" : "off", Date.now());
    return ok({ enabled });
  } catch (e) {
    return handleError(e);
  }
}
