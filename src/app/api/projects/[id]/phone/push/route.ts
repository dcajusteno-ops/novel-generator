import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { buildPhoneBook } from "@/core/phone/book";
import { pingPhone, pushBookToPhone, normalizeTarget, PhoneError } from "@/core/phone/client";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

type Ctx = { params: Promise<{ id: string }> };

interface Body {
  host?: string;
  pin?: string;
  port?: number;
}

/** 把整本书（只含有正文的章）推到手机；手机按 baseHash 合并，有冲突的章保留手机版。 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const body = await readJson<Body>(req);
    const target = normalizeTarget(body.host ?? "", body.pin ?? "", body.port);

    const db = ensureMigrated();
    const project = getProject(id, db);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    let book;
    try {
      book = buildPhoneBook(id, db);
    } catch (e) {
      return fail("INVALID", (e as Error).message, 422);
    }

    const status = await pingPhone(target);
    const push = await pushBookToPhone(target, book);
    return ok({
      phone: { ip: status.ip, port: status.port, version: status.version },
      push,
      chapters: book.chapters.length,
    });
  } catch (e) {
    if (e instanceof PhoneError) return fail(e.code, e.message, e.status);
    return handleError(e);
  }
}
