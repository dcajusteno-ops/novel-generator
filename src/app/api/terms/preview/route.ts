import { ensureMigrated } from "@/core/db/migrate";
import { previewTerms } from "@/core/chapters/termStore";
import { handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 试改：把一段文字按当前词表跑一遍，返回结果与逐条命中。 */
export async function POST(req: Request) {
  try {
    const body = await readJson<{ text?: string; projectId?: string | null }>(req);
    const db = ensureMigrated();
    const result = previewTerms(String(body.text ?? ""), db, body.projectId ?? null);
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}
