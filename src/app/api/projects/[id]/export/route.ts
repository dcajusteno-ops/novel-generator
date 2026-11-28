import { exportMarkdown, exportTxt, runExport, type ExportFormat } from "@/core/export/index";
import { buildBookFile, isBookFormat, safeFileStem } from "@/core/export/book";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** 生成 -> 落盘到 data/exports（md / txt / 技能目录，给技能接班用） */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<{ format?: ExportFormat }>(req);
    const format = (body.format ?? "md") as ExportFormat;
    if (!["md", "txt", "skill-bundle"].includes(format)) {
      return fail("INVALID", `不支持的格式：${format}`, 422);
    }
    const result = runExport(id, format);
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}

function attachment(bytes: Buffer, filename: string, contentType: string): Response {
  const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".")) : "";
  // 老浏览器只认 filename=，新的一律用 RFC 5987 的 filename*
  const asciiFallback = `export${ext}`;
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": contentType,
      "content-length": String(bytes.length),
      "content-disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "cache-control": "no-store",
    },
  });
}

/** 直接下载：?format=txt-platform|zip|docx|pdf|epub|txt|md */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const format = new URL(req.url).searchParams.get("format") ?? "txt-platform";
    const stem = safeFileStem(project.title);

    if (format === "md") {
      const r = exportMarkdown(id);
      return attachment(Buffer.from(r.text, "utf8"), `${stem}.md`, "text/markdown; charset=utf-8");
    }
    if (format === "txt") {
      const r = exportTxt(id);
      return attachment(Buffer.from(r.text, "utf8"), `${stem}.txt`, "text/plain; charset=utf-8");
    }
    if (!isBookFormat(format)) {
      return fail("INVALID", `不支持的格式：${format}`, 422);
    }

    const file = await buildBookFile(id, format);
    return attachment(file.bytes, file.filename, file.contentType);
  } catch (e) {
    return handleError(e);
  }
}
