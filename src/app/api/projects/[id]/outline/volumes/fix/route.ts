import { applyVolumeFix } from "@/core/outline/volumeFix.ts";
import { getProject } from "@/core/db/repos/project.ts";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Params {
  params: Promise<{ id: string }>;
}

/**
 * 卷纲偏差的确定性修复：补伏笔操作、对齐卷初数值、补登记支线。
 * 不调模型，纯改库；修完返回还剩下的偏差数（剩下的一般要靠重新生成）。
 */
export async function POST(req: Request, { params }: Params) {
  try {
    const { id } = await params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = (await readJson<{ volumeIdx?: number; forceNumbers?: boolean }>(req).catch(() => ({}))) as {
      volumeIdx?: number;
      forceNumbers?: boolean;
    };
    const volumeIdx = Number.isFinite(body?.volumeIdx) ? Number(body.volumeIdx) : undefined;
    return ok(
      applyVolumeFix(id, undefined, {
        ...(volumeIdx ? { volumeIdx } : {}),
        ...(body?.forceNumbers ? { forceNumbers: true } : {}),
      }),
    );
  } catch (err) {
    return handleError(err);
  }
}
