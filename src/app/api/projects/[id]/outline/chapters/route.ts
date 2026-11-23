import { generateChapterOutlines, getChapterOutlines } from "@/core/outline/chapters";
import { volumeContractBlockers } from "@/core/outline/contract";
import { chaptersAlignmentForProject } from "@/core/outline/align";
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
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    return ok({ state: getChapterOutlines(id), alignment: chaptersAlignmentForProject(id) });
  } catch (e) {
    return handleError(e);
  }
}

interface Body {
  from?: number;
  to?: number;
  /** 同步等待结果（给脚本/调试用）；页面默认走后台任务，切页不会中断 */
  sync?: boolean;
  /** 作者已知卷契约有问题，仍要生成 */
  force?: boolean;
}

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const body = await readJson<Body>(req);
    const from = Math.max(4, Math.min(project.target_chapters, Number(body.from ?? 4)));
    const to = Math.min(
      project.target_chapters,
      Math.max(from, Number(body.to ?? Math.min(from + 9, project.target_chapters))),
    );

    if (!body.force) {
      const blockers = volumeContractBlockers(id, from, to);
      if (blockers.length) {
        const lines = blockers.map((b) => `第 ${b.fromChapter}–${b.toChapter} 章：${b.errors.join("；")}`);
        return fail(
          "CONTRACT_UNBALANCED",
          `本卷设定契约还有 ${blockers.reduce((n, b) => n + b.errors.length, 0)} 处收支/阶位问题，先重新生成该卷卷纲（或确认后带着现有水位继续）：${lines.join(" ｜ ")}`,
          409,
          { issues: { blockers, canForce: true } },
        );
      }
    }

    if (body.sync) {
      const result = await generateChapterOutlines(id, { from, to });
      return ok({ ...result, state: getChapterOutlines(id), alignment: chaptersAlignmentForProject(id) });
    }

    const already = findRunningJob(id, "chapter.outline");
    if (already) {
      return ok({ taskId: already.id, queued: true, state: getChapterOutlines(id) });
    }

    const job = startJob({
      projectId: id,
      stage: "chapter.outline",
      scopeKey: `${from}-${to}`,
      run: async ({ setProgress, signal }) => {
        return generateChapterOutlines(id, { from, to }, undefined, setProgress, signal);
      },
    });

    return ok({
      taskId: job.id,
      queued: true,
      from,
      to,
      state: getChapterOutlines(id),
    });
  } catch (e) {
    return handleError(e);
  }
}
