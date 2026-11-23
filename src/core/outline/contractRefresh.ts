import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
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
} from "./contract.ts";

/**
 * 按当前大纲把三层契约重新校验一遍，把 status / errors 刷新进表。
 * 不改正文、不改契约内容，只更新校验结果。
 */
export function refreshContracts(projectId: string, db: Db = ensureMigrated()): void {
  const project = db.prepare("SELECT title, world_digest FROM project WHERE id = ?").get(projectId) as
    | { title: string; world_digest: string | null }
    | undefined;
  if (!project) throw new Error("项目不存在");

  const bookRow = getContract<BookContract>(projectId, "book", 0, db);
  const protagonist =
    (
      db
        .prepare("SELECT name FROM character WHERE project_id = ? AND role IN ('protagonist','主角') LIMIT 1")
        .get(projectId) as { name: string } | undefined
    )?.name ?? "";
  if (bookRow) {
    const errors = validateBookContract(bookRow.value, {
      title: project.title,
      protagonistName: protagonist,
      worldDigest: project.world_digest ?? "",
    });
    saveContract(projectId, "book", 0, bookRow.value, errors, db);
  }

  const volumes = db
    .prepare("SELECT idx, from_chapter, to_chapter FROM outline_volume WHERE project_id = ? ORDER BY idx")
    .all(projectId) as { idx: number; from_chapter: number; to_chapter: number }[];
  const book = bookRow?.value ?? null;
  for (const v of volumes) {
    const row = getContract<VolumeContract>(projectId, "volume", v.idx, db);
    if (!row) continue;
    const errors = validateVolumeContract(
      row.value,
      { idx: v.idx, fromChapter: v.from_chapter, toChapter: v.to_chapter },
      book,
    );
    saveContract(projectId, "volume", v.idx, row.value, errors, db);
  }

  for (const v of volumes) {
    const rows = db
      .prepare(
        "SELECT chapter_idx FROM outline_chapter WHERE project_id = ? AND chapter_idx BETWEEN ? AND ? ORDER BY chapter_idx",
      )
      .all(projectId, v.from_chapter, v.to_chapter) as { chapter_idx: number }[];
    const items: ChapterContractInput[] = [];
    for (const r of rows) {
      const c = getContract<ChapterContract>(projectId, "chapter", r.chapter_idx, db);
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
      volume: getContract<VolumeContract>(projectId, "volume", v.idx, db)?.value ?? null,
      volumeRange: { fromChapter: v.from_chapter, toChapter: v.to_chapter },
      prev: getContract<ChapterContract>(projectId, "chapter", v.from_chapter - 1, db)?.value ?? null,
    });
    // 先按「这一轮的结果」整体覆盖：修好的章必须把旧错误清掉，
    // 否则状态会一直停在上一轮的 error 上。
    const errByChapter = new Map<number, string[]>();
    for (const e of errors) {
      const m = e.match(/第\s*(\d+)\s*章/);
      if (!m) continue;
      const idx = Number(m[1]);
      errByChapter.set(idx, [...(errByChapter.get(idx) ?? []), e]);
    }
    for (const r of rows) {
      const row = getContract<ChapterContract>(projectId, "chapter", r.chapter_idx, db);
      if (row) saveContract(projectId, "chapter", r.chapter_idx, row.value, errByChapter.get(r.chapter_idx) ?? [], db);
    }
  }
}
