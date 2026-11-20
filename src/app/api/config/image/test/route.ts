import { getImageConfig, mergeImageConfig, type ImageConfigInput } from "@/core/config/imageStore";
import { testImageConfig } from "@/core/cover/cover";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

export async function POST(req: Request) {
  try {
    const body = await readJson<ImageConfigInput>(req);
    const cfg = mergeImageConfig(body, getImageConfig());
    if (cfg.provider === "cloudflare" && (!cfg.cloudflare.accountId || !cfg.cloudflare.apiToken)) {
      return fail("INVALID", "请填写 Cloudflare Account ID 和 API Token 后再测试", 422);
    }
    const result = await testImageConfig(cfg);
    return ok(result);
  } catch (e) {
    return handleError(e);
  }
}
