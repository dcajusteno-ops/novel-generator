import { generateExtra, listExtras } from "@/core/extras/extras";
import { findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ items: listExtras(id) });
  } catch (e) {
    return handleError(e);
  }
}

interface Body {
  title?: string;
  theme?: string;
  wordCount?: number;
}

/** 生成番外：后台任务，页面通过 /tasks 接进度和实时正文 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);

    const already = findRunningJob(id, "extra");
    if (already) return ok({ taskId: already.id, running: true });

    const body = await readJson<Body>(req);
    const theme = (body.theme ?? "").trim();
    if (theme.length < 4) return fail("INVALID", "请写清楚这篇番外想写什么（至少 4 个字）", 422);

    const job = startJob({
      projectId: id,
      stage: "extra",
      scopeKey: theme.slice(0, 30),
      run: async ({ setProgress, setLiveText, signal }) => {
        return generateExtra(
          id,
          { title: body.title, theme, wordCount: body.wordCount },
          { setProgress, setLiveText, signal },
        );
      },
    });

    return ok({ taskId: job.id, queued: true });
  } catch (e) {
    return handleError(e);
  }
}
