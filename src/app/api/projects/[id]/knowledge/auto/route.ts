import { getProject } from "@/core/db/repos/project";
import {
  getKbAutoSettings,
  kbAutoState,
  runKbAutoMaintenance,
  saveKbAutoSettings,
  type KbAutoPatch,
} from "@/core/knowledge/auto";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** 读取自动维护设置 + 当前状态（已写章数、待抽取章数、草稿数等） */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok(kbAutoState(id));
  } catch (e) {
    return handleError(e);
  }
}

/** 修改自动维护设置 */
export async function PUT(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<Record<string, unknown>>(req);
    const patch: KbAutoPatch = {};
    if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
    if (typeof body.sync === "boolean") patch.sync = body.sync;
    if (typeof body.extract === "boolean") patch.extract = body.extract;
    if (typeof body.autoApprove === "boolean") patch.autoApprove = body.autoApprove;
    if (body.everyChapters !== undefined) {
      const n = Math.floor(Number(body.everyChapters));
      if (!Number.isFinite(n) || n < 1 || n > 100) {
        return fail("INVALID", "抽取间隔只能是 1-100 之间的整数", 422);
      }
      patch.everyChapters = n;
    }
    saveKbAutoSettings(id, patch);
    return ok(kbAutoState(id));
  } catch (e) {
    return handleError(e);
  }
}

/**
 * 立即维护一次：强制增量同步 + 若还有没抽的章节就立刻起一批后台抽取。
 * 同步是确定性的（不调模型）；抽取走后台任务，页面用 /tasks 接进度。
 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const settings = getKbAutoSettings(id);
    if (!settings.enabled) return fail("DISABLED", "自动维护已关闭，先打开再维护", 409);
    const result = runKbAutoMaintenance(id);
    return ok({ ...result, state: kbAutoState(id) });
  } catch (e) {
    return handleError(e);
  }
}
