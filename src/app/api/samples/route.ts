import { ensureMigrated } from "@/core/db/migrate";
import { analyzeSample, importSampleFromFile, importSampleFromText, listSamples } from "@/core/samples/store";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 样板书列表（含画像与副本结构，不返回原文） */
export async function GET() {
  try {
    return ok({ samples: listSamples(ensureMigrated()) });
  } catch (e) {
    return handleError(e);
  }
}

/**
 * 导入样书：
 * - { path: "D:\\...\\某本书.txt" }：读本机路径（服务端可访问的路径）；
 * - { text: "整本正文", title?: "...", genre?: "快穿" }：直接贴文本。
 * 导入后自动跑一次画像提炼（模型没配/失败时用兜底画像，不阻塞导入）。
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<{ path?: string; text?: string; genre?: string; analyze?: boolean }>(req);
    const db = ensureMigrated();
    const target = body.path?.trim();
    const text = body.text;
    if (!target && !text) return fail("BAD_INPUT", "要么给 path（本机 txt 路径），要么给 text（正文）");
    if (target && text) return fail("BAD_INPUT", "path 与 text 只能给一个");

    const sample = target
      ? importSampleFromFile(target, { genre: body.genre }, db)
      : importSampleFromText(text!, { genre: body.genre ?? null }, db);

    // 导入即提炼：用户点一次导入就能拿到可用的画像；失败不阻塞，前端可再点「重新提炼」
    if (body.analyze !== false) {
      try {
        const analyzed = await analyzeSample(sample.id, db);
        return ok({ sample: analyzed, analyzed: true });
      } catch (e) {
        return ok({
          sample,
          analyzed: false,
          analyzeError: (e as Error).message,
          hint: "样书已导入，但画像提炼失败（大概率是模型没配）。画像缺失时会用结构兜底画像，生成链路照样能用。",
        });
      }
    }
    return ok({ sample, analyzed: false });
  } catch (e) {
    return handleError(e);
  }
}
