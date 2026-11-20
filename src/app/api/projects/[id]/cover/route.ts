import fs from "node:fs";
import {
  generateCover,
  getCoverFilePath,
  getCoverMeta,
  normalizeCoverComposition,
  normalizeCoverStyle,
} from "@/core/cover/cover";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

type Ctx = { params: Promise<{ id: string }> };

/** 返回封面图片；?meta=1 时返回是否存在及版本号 */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const meta = getCoverMeta(id);
    if (new URL(req.url).searchParams.get("meta") === "1") return ok(meta);
    if (!meta.exists) return new Response("no cover", { status: 404 });

    const file = getCoverFilePath(id);
    const buf = fs.readFileSync(file);
    return new Response(new Uint8Array(buf), {
      headers: {
        "content-type": meta.contentType ?? "image/jpeg",
        "content-length": String(buf.length),
        "cache-control": "no-cache, no-transform",
      },
    });
  } catch (e) {
    return handleError(e);
  }
}

/** 自动生成封面提示词并调用免费生图接口；body 可指定画风 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ style?: string; composition?: string }>(req);
    const style = normalizeCoverStyle(body.style);
    const composition = normalizeCoverComposition(body.composition);
    const result = await generateCover(id, style, composition);
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}
