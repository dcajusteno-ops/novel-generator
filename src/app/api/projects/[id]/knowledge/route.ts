import { getProject } from "@/core/db/repos/project";
import {
  KB_KIND_LABEL,
  KB_RELATION_LABEL,
  KB_STATUS_LABEL,
  confirmEntries,
  countEntries,
  createEntry,
  detectConflicts,
  knowledgeStats,
  listEntries,
  type KbKind,
  type KbStatus,
} from "@/core/knowledge/knowledge";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 知识库列表 + 统计 + 冲突 */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const url = new URL(req.url);
    const kindRaw = url.searchParams.get("kind") ?? "all";
    const kind = (KB_KIND_LABEL as Record<string, string>)[kindRaw] ? (kindRaw as KbKind) : "all";
    const statusRaw = url.searchParams.get("status") ?? "all";
    const status = (KB_STATUS_LABEL as Record<string, string>)[statusRaw] ? (statusRaw as KbStatus) : "all";
    const q = url.searchParams.get("q") ?? "";
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 300) || 300));
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
    const opts = { kind, status, q, limit, offset } as Parameters<typeof listEntries>[2];
    const entries = listEntries(id, undefined, opts);
    return ok({
      entries,
      total: countEntries(id, undefined, { kind, status, q }),
      stats: knowledgeStats(id),
      conflicts: detectConflicts(id),
      labels: { kinds: KB_KIND_LABEL, statuses: KB_STATUS_LABEL, relations: KB_RELATION_LABEL },
    });
  } catch (e) {
    return handleError(e);
  }
}

/** 新建词条 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<Record<string, unknown>>(req);
    const r = createEntry(id, {
      kind: String(body.kind ?? "") as KbKind,
      name: String(body.name ?? ""),
      aliases: Array.isArray(body.aliases) ? body.aliases.map(String) : [],
      summary: typeof body.summary === "string" ? body.summary : "",
      detail: typeof body.detail === "string" ? body.detail : "",
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
      importance: Number(body.importance) || 3,
      status: (typeof body.status === "string" ? body.status : "canon") as KbStatus,
      locked: Boolean(body.locked),
      firstChapter: body.firstChapter == null ? null : Number(body.firstChapter),
    });
    return ok(r);
  } catch (e) {
    return handleError(e);
  }
}
