import { craftDb, craftStats } from "@/core/craft/store";
import { extractCraftFromText } from "@/core/craft/extract";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * 把一段范文/章节/拆书稿交给模型提炼成知识条目（同步返回结果）。
 * 文本上限 24000 字（内部按 12000 字分块，最多 2 块），避免一次请求跑太久。
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Record<string, unknown>>(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length < 40) return fail("BAD_REQUEST", "抽取内容太短（至少 40 字）");
    if (text.length > 24000) return fail("BAD_REQUEST", "一次最多 24000 字，请分段抽取");
    const controller = new AbortController();
    const res = await extractCraftFromText(craftDb(), {
      setProgress: () => {},
      signal: controller.signal,
    }, {
      text,
      title: typeof body.title === "string" ? body.title : undefined,
      sourceRef: typeof body.sourceRef === "string" ? body.sourceRef : "",
    });
    return ok({ ...res, stats: craftStats(craftDb()) });
  } catch (e) {
    return handleError(e);
  }
}
