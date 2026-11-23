import { craftDb, importCraft, importCraftText, type CraftKind } from "@/core/craft/store";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 导入：
 * - { bundle } 导入整库（novel-craft v1）
 * - { text, mode, title, kind, stage, ... } 粘贴/上传文本直接成条（mode=sections 按 ## 标题拆条）
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Record<string, unknown>>(req);
    const db = craftDb();
    if (body.bundle) {
      const res = importCraft(db, body.bundle);
      return ok(res);
    }
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) return fail("BAD_REQUEST", "导入内容为空");
    const mode = body.mode === "sections" ? "sections" : "single";
    const res = importCraftText(db, {
      text,
      mode,
      title: typeof body.title === "string" ? body.title : undefined,
      kind: (typeof body.kind === "string" ? body.kind : "methodology") as CraftKind,
      stage: typeof body.stage === "string" ? body.stage : "any",
      channel: typeof body.channel === "string" ? body.channel : "",
      genre: typeof body.genre === "string" ? body.genre : "",
      tags: typeof body.tags === "string" ? body.tags : Array.isArray(body.tags) ? (body.tags as unknown[]).map(String) : [],
      importance: body.importance == null ? 3 : Number(body.importance),
    });
    return ok(res);
  } catch (e) {
    return handleError(e);
  }
}
