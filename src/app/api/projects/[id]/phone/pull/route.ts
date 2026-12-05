import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { chapterContentOf, planPull } from "@/core/phone/diff";
import { applyManualContent } from "@/core/chapters/manual-save";
import { normalizeTarget, pingPhone, pullPhoneBook, PhoneError } from "@/core/phone/client";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

interface Body {
  host?: string;
  pin?: string;
  port?: number;
  apply?: boolean;
  /** 只应用这些章（不传则只应用「仅手机改过」的安全章） */
  chapters?: number[];
}

const MAX_APPLY = 60;

/** 从手机取回这本书并比对；apply=true 时把选中的章写回正文库。 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const body = await readJson<Body>(req);
    const target = normalizeTarget(body.host ?? "", body.pin ?? "", body.port);

    const db = ensureMigrated();
    const project = getProject(id, db);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const status = await pingPhone(target);
    const book = await pullPhoneBook(target, id);
    if (book.bookId !== id) {
      return fail("INVALID", "手机上打开的不是这本书，先让电脑把这本书推过去再拉取。", 409);
    }

    const plan = planPull(id, book, db);

    const applied: { chapterIdx: number; ok: boolean; version?: number; wordCount?: number; error?: string }[] = [];
    if (body.apply) {
      const requested = Array.isArray(body.chapters)
        ? [...new Set(body.chapters.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
        : plan.safeChapters;
      for (const chapterIdx of requested.slice(0, MAX_APPLY)) {
        const content = chapterContentOf(book, chapterIdx);
        if (!content) {
          applied.push({ chapterIdx, ok: false, error: "手机这一章没有正文" });
          continue;
        }
        try {
          const r = await applyManualContent({
            projectId: id,
            chapterIdx,
            content,
            db,
            note: "手机同步",
            checkContinuity: false,
            // 摘要/状态卡不在这里等模型：先把正文写进库，派生数据后台补
            derive: "background",
          });
          applied.push({ chapterIdx, ok: true, version: r.version, wordCount: r.wordCount });
        } catch (e) {
          applied.push({ chapterIdx, ok: false, error: (e as Error).message });
        }
      }
    }

    return ok({
      phone: { ip: status.ip, port: status.port, version: status.version },
      title: plan.title,
      rows: plan.rows,
      safeChapters: plan.safeChapters,
      lastRead: book.lastRead,
      applied,
      appliedLimit: MAX_APPLY,
    });
  } catch (e) {
    if (e instanceof PhoneError) return fail(e.code, e.message, e.status);
    return handleError(e);
  }
}
