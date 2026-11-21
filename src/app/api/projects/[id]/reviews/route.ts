import { createAndLocateNote, listReviewNotes, getReviewMatches } from "@/core/review/notes";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const db = ensureMigrated();
    const url = new URL(req.url);
    const chapter = Number(url.searchParams.get("chapter"));
    const notes = listReviewNotes(id, db).filter((n) => !Number.isFinite(chapter) || n.chapterIdx === chapter);
    return ok({
      notes: notes.map((n) => ({ ...n, matches: getReviewMatches(id, n.id, db) })),
    });
  } catch (e) {
    return handleError(e);
  }
}

/** 建意见：同步定位（只读，不改正文），返回命中的跨章句子 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ chapterIdx?: number; instruction?: string }>(req);
    const chapterIdx = Number(body.chapterIdx);
    const instruction = String(body.instruction ?? "").trim();
    if (!Number.isFinite(chapterIdx) || chapterIdx < 1) return fail("BAD_REQUEST", "缺少章节序号", 400);
    if (instruction.length < 4) return fail("BAD_REQUEST", "意见太短：至少写 4 个字", 400);
    const { note, matches } = await createAndLocateNote(id, chapterIdx, instruction, undefined);
    return ok({ note, matches });
  } catch (e) {
    return handleError(e);
  }
}
