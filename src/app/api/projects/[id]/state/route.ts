import { getStateBefore } from "@/core/state/state";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";
import type { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 查看某章开写前的状态卡（默认下一章：最后一章 + 1） */
export async function GET(req: NextRequest, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const db = ensureMigrated();

    const q = Number(req.nextUrl.searchParams.get("chapter") ?? 0);
    let chapter = Number.isFinite(q) && q > 0 ? Math.floor(q) : 0;
    if (!chapter) {
      const last = db
        .prepare(`SELECT COALESCE(MAX(chapter_idx), 0) AS last FROM chapter WHERE project_id = ? AND word_count > 300`)
        .get(id) as unknown as { last: number };
      chapter = Number(last?.last ?? 0) + 1;
    }

    const state = getStateBefore(id, chapter, db);
    const count = db
      .prepare(`SELECT COUNT(*) AS n FROM chapter_state WHERE project_id = ?`)
      .get(id) as unknown as { n: number };
    return ok({ chapter, state, chapters: Number(count?.n ?? 0) });
  } catch (e) {
    return handleError(e);
  }
}
