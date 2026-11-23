import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";
import { refreshContracts } from "@/core/outline/contractRefresh.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

function contractRows(projectId: string) {
  const db = ensureMigrated();
  return db
    .prepare(
      `SELECT scope, ref_idx, status, errors_json, contract_json, updated_at
       FROM outline_contract WHERE project_id = ?
       ORDER BY CASE scope WHEN 'book' THEN 0 WHEN 'volume' THEN 1 ELSE 2 END, ref_idx`,
    )
    .all(projectId) as {
    scope: "book" | "volume" | "chapter";
    ref_idx: number;
    status: "ok" | "error" | "stale";
    errors_json: string;
    contract_json: string;
    updated_at: number;
  }[];
}

function toView(rows: ReturnType<typeof contractRows>) {
  return rows.map((r) => ({
    scope: r.scope,
    refIdx: r.ref_idx,
    status: r.status,
    errors: (() => {
      try {
        const v = JSON.parse(r.errors_json);
        return Array.isArray(v) ? v.map(String) : [];
      } catch {
        return [];
      }
    })(),
    contract: (() => {
      try {
        return JSON.parse(r.contract_json || "null");
      } catch {
        return null;
      }
    })(),
    updatedAt: r.updated_at,
  }));
}

/** 列出全书/分卷/分章契约，供大纲页展示与人工回改 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    return ok({ contracts: toView(contractRows(id)) });
  } catch (e) {
    return handleError(e);
  }
}

/** 按当前大纲重跑契约校验，把 status/errors 刷新到表里（只读正文，不改稿） */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    const project = db.prepare("SELECT 1 AS ok FROM project WHERE id = ?").get(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    refreshContracts(id, db);
    return ok({ contracts: toView(contractRows(id)) });
  } catch (e) {
    return handleError(e);
  }
}
