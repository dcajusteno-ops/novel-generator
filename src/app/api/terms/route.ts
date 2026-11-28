import { ensureMigrated } from "@/core/db/migrate";
import {
  TermError,
  createTermRule,
  listTermRules,
  type TermInput,
} from "@/core/chapters/termStore";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 名词替换词表：GET 列表，POST 新增。
 * 带 `?project=<id>` 时返回「全局 + 这本书」两套规则（本书覆盖的全局行会标 overriddenByProject）。
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const project = url.searchParams.get("project")?.trim() || null;
    const db = ensureMigrated();
    return ok({ project, terms: listTermRules(db, project) });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(req: Request) {
  try {
    const body = await readJson<TermInput>(req);
    const db = ensureMigrated();
    const term = createTermRule(body, db);
    return ok({ term });
  } catch (e) {
    if (e instanceof TermError) return fail("TERM_INVALID", e.message, 400);
    return handleError(e);
  }
}
