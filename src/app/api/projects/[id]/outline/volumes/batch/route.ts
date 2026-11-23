import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { planVolumeBatch, runVolumeBatch, volumeBatchPreview } from "@/core/outline/volumeBatch";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

const STAGE = "volume.batch";
/** 这些任务跑着的时候不要再来一批卷纲，避免两边抢同一个项目的 LLM 配额和契约水位 */
const BUSY_STAGES = ["outline", "volume", STAGE, "chapter.outline", "chapter", "autopilot", "quick"];

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok(volumeBatchPreview(id));
  } catch (e) {
    return handleError(e);
  }
}

interface Body {
  from?: number;
  to?: number;
  count?: number;
  force?: boolean;
}

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<Body>(req);
    const opts = {
      from: Number.isFinite(body.from) ? Number(body.from) : undefined,
      to: Number.isFinite(body.to) ? Number(body.to) : undefined,
      count: Number.isFinite(body.count) ? Number(body.count) : undefined,
      force: Boolean(body.force),
    };

    for (const stage of BUSY_STAGES) {
      if (findRunningJob(id, stage)) {
        return fail("BUSY", "这本书还有一个生成任务在跑，等它结束再来（或先停下它）", 409, {
          hint: `正在跑：${stage}`,
        });
      }
    }

    const plan = planVolumeBatch(id, opts);
    if (plan.length === 0) {
      return fail("NOTHING_TO_DO", "要生成的卷都已经有卷纲了；要重写请勾选「重新生成」", 422);
    }

    const { id: taskId } = startJob({
      projectId: id,
      stage: STAGE,
      scopeKey: `${plan[0]}-${plan[plan.length - 1]}-${plan.length}${opts.force ? "-force" : ""}`,
      run: async ({ setProgress, signal }) => {
        const res = await runVolumeBatch(id, opts, { setProgress, signal });
        const tail = res.failed.length
          ? `；${res.failed.length} 卷失败：${res.failed.map((f) => `第 ${f.volumeIdx} 卷（${f.message}）`).join("、")}`
          : "";
        const head = res.generated > 0 ? `卷纲生成完成：${res.generated} 卷` : "没有生成任何卷纲";
        const stopped = res.skipped > 0 ? `，${res.skipped} 卷因停止而跳过` : "";
        return { message: `${head}${stopped}${tail}`, generated: res.generated, failed: res.failed };
      },
    });

    return ok({ taskId, plan });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const task = findRunningJob(id, STAGE);
    if (!task) return ok({ cancelled: false, note: "没有正在跑的一键生成卷纲" });
    cancelJob(id, STAGE);
    return ok({ cancelled: true, taskId: task.id });
  } catch (e) {
    return handleError(e);
  }
}
