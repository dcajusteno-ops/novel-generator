import { runAutopilot } from "@/core/chapters/autopilot";
import { getWritingGoal, normalizeWordsMode, saveWritingGoal } from "@/core/goals/store";
import { cancelJob, findRunningJob, startJob } from "@/core/jobs/runner";
import { getProject } from "@/core/db/repos/project";
import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Ctx = { params: Promise<{ id: string }> };

interface Body {
  until?: number;
  targetWords?: number;
  wordsMode?: string;
  chunkSize?: number;
}

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const busy =
      findRunningJob(id, "autopilot") ??
      findRunningJob(id, "chapter") ??
      findRunningJob(id, "chapter.outline") ??
      // 手动单章生成也占着正文：两个任务同时写同一章会互相覆盖
      findRunningJob(id, "chapter.write");
    if (busy) {
      return fail("BUSY", "已有生成任务在运行，请等它完成或先停止", 409);
    }

    const body = await readJson<Body>(req);
    const saved = getWritingGoal(id);
    const until = Math.max(
      1,
      Math.min(
        project.target_chapters,
        Math.floor(Number(body.until ?? saved?.untilChapter ?? project.target_chapters)),
      ),
    );
    const chunkSize = Math.max(1, Math.min(20, Math.floor(Number(body.chunkSize ?? 10))));
    const targetWords = Math.max(0, Math.floor(Number(body.targetWords ?? saved?.targetWords ?? 0)));
    const wordsMode = normalizeWordsMode(body.wordsMode ?? saved?.wordsMode);
    saveWritingGoal(id, { untilChapter: until, targetWords, wordsMode });

    const db = ensureMigrated();
    const job = startJob(
      {
        projectId: id,
        stage: "autopilot",
        scopeKey: `${until}-${chunkSize}`,
        run: async ({ setProgress, setLiveText, signal }) => {
          return runAutopilot(id, { until, targetWords, wordsMode, chunkSize }, { setProgress, setLiveText, signal }, db);
        },
      },
      db,
    );

    return ok({ taskId: job.id, until, targetWords, wordsMode, chunkSize });
  } catch (e) {
    return handleError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ cancelled: cancelJob(id, "autopilot") });
  } catch (e) {
    return handleError(e);
  }
}
