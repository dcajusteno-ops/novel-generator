import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { applyLockedFacts, getAdjudicated, listFacts, lockFact, markAdjudicated, unlockFact, type FactKind } from "@/core/continuity/facts";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const KINDS = new Set(["number", "countdown", "item", "rank", "location"]);

/** 列出已锁定的事实 + 已裁决的问题 id */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const db = ensureMigrated();
    return ok({ facts: listFacts(id, db), adjudicated: getAdjudicated(id, db) });
  } catch (e) {
    return handleError(e);
  }
}

/**
 * 一次选边：把「第 N 章这个指标/物品的真相」写成全局事实，并可关联一条问题 id。
 * 数值/倒计时类会立刻回写正文；物品/阶位/地点类先作为裁决记录，供后续修复与终检引用。
 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{
      kind?: string;
      key?: string;
      chapterIdx?: number;
      value?: unknown;
      quote?: string;
      note?: string;
      issueId?: string;
      apply?: boolean;
    }>(req);
    const kind = String(body.kind ?? "") as FactKind;
    if (!KINDS.has(kind)) return fail("BAD_REQUEST", "kind 只能是 number / countdown / item / rank / location");
    const key = typeof body.key === "string" ? body.key.trim() : "";
    const chapterIdx = Number(body.chapterIdx);
    if (!key) return fail("BAD_REQUEST", "缺少 key（如 积分、安神铃、阶位）");
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("BAD_REQUEST", "chapterIdx 不合法");
    const db = ensureMigrated();
    const fact = lockFact(
      id,
      { kind, key, chapterIdx, value: body.value ?? null, quote: body.quote, note: body.note },
      db,
    );
    const applied = body.apply === false ? null : applyLockedFacts(id, db);
    const adjudicated = body.issueId ? markAdjudicated(id, body.issueId, db) : getAdjudicated(id, db);
    return ok({ fact, applied, adjudicated });
  } catch (e) {
    return handleError(e);
  }
}

/** 撤销一条裁决 */
export async function DELETE(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const url = new URL(req.url);
    const kind = String(url.searchParams.get("kind") ?? "") as FactKind;
    const key = String(url.searchParams.get("key") ?? "").trim();
    if (!KINDS.has(kind) || !key) return fail("BAD_REQUEST", "需要 kind 与 key");
    const removed = unlockFact(id, kind, key, ensureMigrated());
    return ok({ removed });
  } catch (e) {
    return handleError(e);
  }
}
