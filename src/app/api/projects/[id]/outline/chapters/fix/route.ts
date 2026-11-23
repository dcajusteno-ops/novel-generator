import { getProject } from "@/core/db/repos/project.ts";
import { applyChapterFix } from "@/core/outline/chapterFix.ts";
import { fail, handleError, ok } from "@/server/http.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 章纲「一键修复」：只修伏笔错位，不调模型。
 * 没写正文的章 → 直接补上缺的 plant/payoff；正文已定的章 → 顺延到后面第一个可写章。
 */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok(applyChapterFix(id));
  } catch (err) {
    return handleError(err);
  }
}
