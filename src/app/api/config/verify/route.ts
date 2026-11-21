import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** L3 复核模型：与写作模型不同的第二个模型，只用于修复后的独立验证 */
export async function GET() {
  try {
    const db = ensureMigrated();
    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'verify_model'`).get() as
      | { value_json?: string }
      | undefined;
    let model = "";
    try {
      const raw = row?.value_json ? JSON.parse(row.value_json) : "";
      model = typeof raw === "string" ? raw : String((raw as { model?: string })?.model ?? "");
    } catch {
      model = "";
    }
    return ok({ model });
  } catch (e) {
    return handleError(e);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<{ model?: string }>(req);
    const model = (body.model ?? "").trim().slice(0, 200);
    if (model && !/^[\w.:/@-]+$/.test(model)) return fail("INVALID", "模型名含非法字符", 422);
    const db = ensureMigrated();
    db.prepare(
      `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run("verify_model", JSON.stringify(model), Date.now());
    return ok({ model });
  } catch (e) {
    return handleError(e);
  }
}
