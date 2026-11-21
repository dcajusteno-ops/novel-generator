import { ensureMigrated } from "@/core/db/migrate";
import { fail, handleError, ok } from "@/server/http";
import {
  getContract,
  saveContract,
  validateBookContract,
  validateChapterContracts,
  validateVolumeContract,
  type BookContract,
  type ChapterContract,
  type ChapterContractInput,
  type VolumeContract,
} from "@/core/outline/contract";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

function contractRows(projectId: string) {
  const db = ensureMigrated();
  return db
    .prepare(
      `SELECT scope, ref_idx, status, errors_json, contract_json, updated_at
       FROM outline_contract WHERE project_id = ?
       ORDER BY CASE scope WHEN 'book' THEN 0 WHEN 'volume' THEN 1 ELSE 2 END, ref_idx`,
    )
    .all(projectId) as {
    scope: "book" | "volume" | "chapter";
    ref_idx: number;
    status: "ok" | "error" | "stale";
    errors_json: string;
    contract_json: string;
    updated_at: number;
  }[];
}

function toView(rows: ReturnType<typeof contractRows>) {
  return rows.map((r) => ({
    scope: r.scope,
    refIdx: r.ref_idx,
    status: r.status,
    errors: (() => {
      try {
        const v = JSON.parse(r.errors_json);
        return Array.isArray(v) ? v.map(String) : [];
      } catch {
        return [];
      }
    })(),
    contract: (() => {
      try {
        return JSON.parse(r.contract_json || "null");
      } catch {
        return null;
      }
    })(),
    updatedAt: r.updated_at,
  }));
}

/** 列出全书/分卷/分章契约，供大纲页展示与人工回改 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    return ok({ contracts: toView(contractRows(id)) });
  } catch (e) {
    return handleError(e);
  }
}

/** 按当前大纲重跑契约校验，把 status/errors 刷新到表里（只读正文，不改稿） */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const db = ensureMigrated();
    const project = db
      .prepare("SELECT title, world_digest FROM project WHERE id = ?")
      .get(id) as { title: string; world_digest: string | null } | undefined;
    if (!project) return fail("NOT_FOUND", "项目不存在", 404);

    const bookRow = getContract<BookContract>(id, "book", 0, db);
    const protagonist =
      (
        db
          .prepare("SELECT name FROM character WHERE project_id = ? AND role IN ('protagonist','主角') LIMIT 1")
          .get(id) as { name: string } | undefined
      )?.name ?? "";
    if (bookRow) {
      const errors = validateBookContract(bookRow.value, {
        title: project.title,
        protagonistName: protagonist,
        worldDigest: project.world_digest ?? "",
      });
      saveContract(id, "book", 0, bookRow.value, errors, db);
    }

    const volumes = db
      .prepare("SELECT idx, from_chapter, to_chapter FROM outline_volume WHERE project_id = ? ORDER BY idx")
      .all(id) as { idx: number; from_chapter: number; to_chapter: number }[];
    const book = bookRow?.value ?? null;
    for (const v of volumes) {
      const row = getContract<VolumeContract>(id, "volume", v.idx, db);
      if (!row) continue;
      const errors = validateVolumeContract(
        row.value,
        { idx: v.idx, fromChapter: v.from_chapter, toChapter: v.to_chapter },
        book,
      );
      saveContract(id, "volume", v.idx, row.value, errors, db);
    }

    for (const v of volumes) {
      const rows = db
        .prepare(
          "SELECT chapter_idx FROM outline_chapter WHERE project_id = ? AND chapter_idx BETWEEN ? AND ? ORDER BY chapter_idx",
        )
        .all(id, v.from_chapter, v.to_chapter) as { chapter_idx: number }[];
      const items: ChapterContractInput[] = [];
      for (const r of rows) {
        const c = getContract<ChapterContract>(id, "chapter", r.chapter_idx, db);
        if (!c) continue;
        items.push({
          ...c.value,
          chapterIdx: r.chapter_idx,
          goal: "",
          scenes: [],
          conflict: "",
          infoGain: "",
          mustHit: [],
        });
      }
      if (items.length === 0) continue;
      const errors = validateChapterContracts(items, {
        book,
        volume: getContract<VolumeContract>(id, "volume", v.idx, db)?.value ?? null,
        volumeRange: { fromChapter: v.from_chapter, toChapter: v.to_chapter },
        prev: getContract<ChapterContract>(id, "chapter", v.from_chapter - 1, db)?.value ?? null,
      });
      for (const e of errors) {
        const m = e.match(/第\s*(\d+)\s*章/);
        if (!m) continue;
        const row = getContract<ChapterContract>(id, "chapter", Number(m[1]), db);
        if (row) saveContract(id, "chapter", Number(m[1]), row.value, [e], db);
      }
    }

    return ok({ contracts: toView(contractRows(id)) });
  } catch (e) {
    return handleError(e);
  }
}
