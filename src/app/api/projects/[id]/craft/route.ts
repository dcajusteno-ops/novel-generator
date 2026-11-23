import { getProject } from "@/core/db/repos/project";
import { craftDb } from "@/core/craft/store";
import { renderCraftBlock, selectCraftDocs } from "@/core/craft/retrieval";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 注入预览：给定阶段与焦点，返回这一次生成会引用哪几条知识、以及真实注入的文本。
 * 预览不记使用次数（touch=false），方便反复调参。
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const url = new URL(req.url);
    const stage = url.searchParams.get("stage") ?? "chapter";
    const focus = url.searchParams.get("focus") ?? "";
    const maxChars = Math.min(2000, Math.max(200, Number(url.searchParams.get("maxChars") ?? 700) || 700));
    const db = craftDb();
    const hits = await selectCraftDocs(db, {
      stage,
      channel: project.channel ?? "",
      genre: project.genre ?? "",
      focus,
      limit: 4,
    });
    const block = await renderCraftBlock(db, {
      stage,
      channel: project.channel ?? "",
      genre: project.genre ?? "",
      focus,
      maxChars,
      touch: false,
    });
    return ok({
      stage,
      focus,
      channel: project.channel ?? "",
      genre: project.genre ?? "",
      hits: hits.map((h) => ({
        id: h.doc.id,
        kind: h.doc.kind,
        title: h.doc.title,
        stage: h.doc.stage,
        source: h.doc.source,
        importance: h.doc.importance,
        summary: h.doc.summary,
      })),
      block,
      chars: block.length,
    });
  } catch (e) {
    return handleError(e);
  }
}
