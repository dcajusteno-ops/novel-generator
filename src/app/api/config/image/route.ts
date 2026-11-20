import {
  imageConfigView,
  saveImageConfig,
  type ImageConfigInput,
} from "@/core/config/imageStore";
import { handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return ok(imageConfigView());
  } catch (e) {
    return handleError(e);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<ImageConfigInput>(req);
    saveImageConfig(body);
    return ok(imageConfigView());
  } catch (e) {
    return handleError(e);
  }
}
