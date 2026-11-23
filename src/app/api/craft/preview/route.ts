import { craftDb } from "@/core/craft/store";
import { renderCraftBlock, selectCraftDocs } from "@/core/craft/retrieval";
import { embedderStatus } from "@/core/llm/embed";
import { rerankEnabled } from "@/core/craft/rerank";
import { handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 全局注入预览（不绑定项目）：看某个阶段+焦点会命中哪几条、注入什么文本 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const stage = url.searchParams.get("stage") ?? "chapter";
    const focus = url.searchParams.get("focus") ?? "";
    const channel = url.searchParams.get("channel") ?? "";
    const genre = url.searchParams.get("genre") ?? "";
    const maxChars = Math.min(2000, Math.max(200, Number(url.searchParams.get("maxChars") ?? 700) || 700));
    const db = craftDb();
    const hits = await selectCraftDocs(db, { stage, channel, genre, focus, limit: 4 });
    const block = await renderCraftBlock(db, { stage, channel, genre, focus, maxChars, touch: false });
    return ok({
      stage,
      focus,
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
      /** 语义能力状态：向量器（可选）+ LLM 重排（默认开） */
      semantic: embedderStatus(db),
      rerank: rerankEnabled(),
    });
  } catch (e) {
    return handleError(e);
  }
}
