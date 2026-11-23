import { validateVolumeAgainstBook } from "@/core/outline/align";
import { generateVolumeOutline, getOutline } from "@/core/outline/generate";
import { getProject } from "@/core/db/repos/project";
import { fail, handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

type Ctx = { params: Promise<{ id: string; idx: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const volumeIdx = Number(idx);
    if (!Number.isInteger(volumeIdx) || volumeIdx < 1) return fail("INVALID", "卷号不合法", 422);

    const state = getOutline(id);
    const volume = state.volumes.find((v) => v.idx === volumeIdx);
    if (!volume) return fail("NOT_FOUND", `第 ${volumeIdx} 卷不存在，先生成全书大纲`, 404);
    return ok({
      book: state.book,
      volume,
      detail: state.volumeOutlines.find((v) => v.volumeIdx === volumeIdx) ?? null,
      alignment: validateVolumeAgainstBook(id, volumeIdx),
      volumes: state.volumes,
      legacy: state.legacy,
      project: { title: project.title, targetChapters: project.target_chapters },
    });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const project = getProject(id);
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);
    const volumeIdx = Number(idx);
    if (!Number.isInteger(volumeIdx) || volumeIdx < 1) return fail("INVALID", "卷号不合法", 422);
    const result = await generateVolumeOutline(id, volumeIdx);
    return ok({ ...result, alignment: validateVolumeAgainstBook(id, volumeIdx) });
  } catch (e) {
    return handleError(e);
  }
}
