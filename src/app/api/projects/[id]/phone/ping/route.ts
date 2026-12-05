import { normalizeTarget, pingPhone, PhoneError } from "@/core/phone/client";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Body {
  host?: string;
  pin?: string;
  port?: number;
}

/** 测试能否连上手机上的阅读器；成功后顺带返回手机上已有的书。 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Body>(req);
    const target = normalizeTarget(body.host ?? "", body.pin ?? "", body.port);
    const status = await pingPhone(target);
    return ok({ status });
  } catch (e) {
    if (e instanceof PhoneError) return fail(e.code, e.message, e.status);
    return handleError(e);
  }
}
