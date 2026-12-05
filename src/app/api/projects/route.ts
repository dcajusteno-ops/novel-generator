import { createProject, listProjects } from "@/core/db/repos/project";
import { seedRecipes } from "@/core/recipes/seed";
import { ensureBrief } from "@/core/db/repos/brief";
import { bindSampleToProject } from "@/core/samples/store";
import { handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const rows = listProjects();
    return ok({
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        channel: r.channel,
        genre: r.genre,
        status: r.status,
        phase: r.phase,
        targetChapters: r.target_chapters,
        chapterWords: r.chapter_words,
        updatedAt: r.updated_at,
      })),
    });
  } catch (e) {
    return handleError(e);
  }
}

interface CreateBody {
  title?: string;
  channel?: string;
  genre?: string;
  subGenre?: string;
  targetChapters?: number;
  chapterWords?: number;
  /** 参考样书：学它的切入角度/节奏/标题法，不做复刻 */
  styleSampleId?: string | null;
}

export async function POST(req: Request) {
  try {
    seedRecipes();
    const body = await readJson<CreateBody>(req);
    const project = createProject({
      title: body.title?.trim() || "未命名作品",
      channel: body.channel,
      genre: body.genre,
      subGenre: body.subGenre,
      targetChapters: body.targetChapters,
      chapterWords: body.chapterWords,
    });
    ensureBrief(project.id);
    if (body.styleSampleId) bindSampleToProject(project.id, body.styleSampleId);
    return ok({ id: project.id, title: project.title });
  } catch (e) {
    return handleError(e);
  }
}
