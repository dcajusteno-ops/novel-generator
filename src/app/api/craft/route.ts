import {
  CRAFT_KIND_LABELS,
  CRAFT_SOURCE_LABELS,
  CRAFT_STAGE_LABELS,
  CRAFT_STATUS_LABELS,
  craftDb,
  createCraftDoc,
  listCraftDocs,
  type CraftKind,
  type CraftSource,
  type CraftStatus,
} from "@/core/craft/store";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 写作知识库列表：全局库，不绑定项目 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const kind = url.searchParams.get("kind") ?? "";
    const stage = url.searchParams.get("stage") ?? "";
    const status = url.searchParams.get("status") ?? "";
    const channel = url.searchParams.get("channel") ?? "";
    const genre = url.searchParams.get("genre") ?? "";
    const q = url.searchParams.get("q") ?? "";
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 300) || 300));
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
    const res = listCraftDocs(craftDb(), { kind, stage, status, channel, genre, q, limit, offset });
    return ok({
      docs: res.docs,
      total: res.total,
      stats: res.stats,
      labels: {
        kinds: CRAFT_KIND_LABELS,
        stages: CRAFT_STAGE_LABELS,
        sources: CRAFT_SOURCE_LABELS,
        statuses: CRAFT_STATUS_LABELS,
      },
    });
  } catch (e) {
    return handleError(e);
  }
}

/** 新建知识条目 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Record<string, unknown>>(req);
    const title = String(body.title ?? "").trim();
    if (!title) return fail("BAD_REQUEST", "标题不能为空");
    const kind = String(body.kind ?? "methodology") as CraftKind;
    if (!(kind in CRAFT_KIND_LABELS)) return fail("BAD_REQUEST", "未知条目类型");
    const source = (typeof body.source === "string" ? body.source : "manual") as CraftSource;
    const status = (typeof body.status === "string" ? body.status : "active") as CraftStatus;
    const res = createCraftDoc(craftDb(), {
      kind,
      title,
      summary: typeof body.summary === "string" ? body.summary : "",
      body: typeof body.body === "string" ? body.body : "",
      tags: Array.isArray(body.tags) ? body.tags.map(String) : typeof body.tags === "string" ? body.tags : [],
      channel: typeof body.channel === "string" ? body.channel : "",
      genre: typeof body.genre === "string" ? body.genre : "",
      stage: typeof body.stage === "string" ? body.stage : "any",
      source,
      status,
      importance: Number(body.importance) || 3,
      locked: Boolean(body.locked),
    });
    return ok(res);
  } catch (e) {
    return handleError(e);
  }
}
