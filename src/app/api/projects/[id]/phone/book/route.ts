import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { buildPhoneBook, PHONE_BOOK_FORMAT, PHONE_BOOK_VERSION } from "@/core/phone/book";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 这本书的手机书文件（供调试/下载查看，正常传书走 push）。 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    const project = getProject(id, db);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const book = buildPhoneBook(id, db);
    return ok({ format: PHONE_BOOK_FORMAT, version: PHONE_BOOK_VERSION, book });
  } catch (e) {
    return handleError(e);
  }
}
