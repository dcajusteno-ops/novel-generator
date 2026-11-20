import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const keyOf = (id: string) => `audit_ignored:${id}`;

function read(db: ReturnType<typeof ensureMigrated>, id: string): string[] {
  const row = db.prepare(`SELECT value_json FROM app_config WHERE key = ?`).get(keyOf(id)) as unknown as
    | { value_json: string }
    | undefined;
  try {
    const list = row ? (JSON.parse(row.value_json) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ fingerprints: read(ensureMigrated(), id) });
  } catch (e) {
    return handleError(e);
  }
}

/** 把一条问题标记为「已人工处理」，检测报告和修复队列都不再显示 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ fingerprint?: string; ignored?: boolean }>(req);
    const fp = (body.fingerprint ?? "").trim();
    if (!fp) return fail("BAD_REQUEST", "缺少 fingerprint", 400);
    const db = ensureMigrated();
    const before = read(db, id);
    const ignored = body.ignored !== false;
    const next = ignored ? [...new Set([...before, fp])] : before.filter((x) => x !== fp);
    db.prepare(
      `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(keyOf(id), JSON.stringify(next), Date.now());
    return ok({ fingerprints: next });
  } catch (e) {
    return handleError(e);
  }
}
