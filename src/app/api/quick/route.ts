import { cancelJob, startJob } from "@/core/jobs/runner";
import { ensureMigrated } from "@/core/db/migrate";
import { requireLlm } from "@/core/config/store";
import { getProject } from "@/core/db/repos/project";
import {
  createQuickProject,
  normalizeQuickOptions,
  runQuickBook,
  type QuickBookOptions,
} from "@/core/quick/pipeline";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

/**
 * 一键开书：建项目与立项同步完成（不调模型），
 * 总览→提交→大纲→章纲→正文 全部扔进后台任务，用一个按钮驱动。
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Partial<QuickBookOptions>>(req);
    let opts: QuickBookOptions;
    try {
      opts = normalizeQuickOptions(body);
    } catch (e) {
      return fail("BAD_REQUEST", (e as Error).message, 400);
    }

    const db = ensureMigrated();
    requireLlm(db);
    const project = createQuickProject(opts, db);
    const job = startJob(
      {
        projectId: project.id,
        stage: "quick",
        scopeKey: `${opts.chapters}-${opts.genre}`,
        run: async ({ setProgress, setLiveText, signal }) =>
          runQuickBook(project.id, opts, { setProgress, setLiveText, signal }, db),
      },
      db,
    );

    return ok({
      projectId: project.id,
      taskId: job.id,
      options: opts,
      note: "已开始：总览 → 设定 → 大纲 → 章纲 → 正文，可在当前页面看进度",
    });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const projectId = new URL(req.url).searchParams.get("projectId") ?? "";
    if (!projectId) return fail("BAD_REQUEST", "缺少 projectId", 400);
    if (!getProject(projectId)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ cancelled: cancelJob(projectId, "quick") });
  } catch (e) {
    return handleError(e);
  }
}
