import type { Db } from "../db/driver.ts";
import { generateVolumeOutline } from "../outline/generate.ts";

export interface PendingChapter {
  idx: number;
  needsOutline: boolean;
}

/** 找到下一章要处理的：优先第一个「有章纲但没正文」的章；没有就返回第一个缺章纲的章 */
export function findNextChapter(db: Db, projectId: string, target: number): PendingChapter | null {
  const rows = db
    .prepare(
      `SELECT oc.chapter_idx AS idx, COALESCE(c.word_count, 0) AS wc, 1 AS outlined
         FROM outline_chapter oc
         LEFT JOIN chapter c ON c.project_id = oc.project_id AND c.chapter_idx = oc.chapter_idx
        WHERE oc.project_id = ?
        UNION ALL
       SELECT c.chapter_idx AS idx, c.word_count AS wc, 0 AS outlined
         FROM chapter c
        WHERE c.project_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM outline_chapter oc
             WHERE oc.project_id = c.project_id AND oc.chapter_idx = c.chapter_idx
          )`,
    )
    .all(projectId, projectId) as unknown as { idx: number; wc: number; outlined: number }[];
  const seen = new Map<number, { wc: number; outlined: boolean }>();
  for (const r of rows) seen.set(r.idx, { wc: r.wc, outlined: r.outlined === 1 });

  for (let i = 1; i <= target; i++) {
    const row = seen.get(i);
    // 开篇三章可能只有开篇计划、没有逐章章纲；正文已写完（>300 字）就不再拦着后面的章
    if (row && !row.outlined && row.wc > 300) continue;
    if (row && row.outlined && row.wc > 300) continue;
    if (!row) return { idx: i, needsOutline: true };
    if (!row.outlined) return { idx: i, needsOutline: true };
    return { idx: i, needsOutline: false };
  }
  return null;
}

/** 跨卷时自动补齐下一卷的卷纲，保证「写到卷末自动换卷」 */
export async function ensureVolumeOutlines(
  db: Db,
  projectId: string,
  from: number,
  to: number,
  onProgress: (p: { message: string; done?: number; total?: number }) => void,
  total = 0,
  done = 0,
  signal?: AbortSignal,
): Promise<void> {
  const vols = db
    .prepare(
      `SELECT v.idx, v.from_chapter, v.to_chapter,
              CASE WHEN EXISTS (
                       SELECT 1 FROM volume_outline vo
                        WHERE vo.project_id = v.project_id AND vo.volume_idx = v.idx
                     )
                     OR (v.beats_json IS NOT NULL AND v.beats_json NOT IN ('', '[]'))
                   THEN 1 ELSE 0 END AS has_detail
         FROM outline_volume v
        WHERE v.project_id = ? AND v.to_chapter >= ? AND v.from_chapter <= ?
        ORDER BY v.idx`,
    )
    .all(projectId, from, to) as unknown as {
    idx: number;
    from_chapter: number;
    to_chapter: number;
    has_detail: number;
  }[];

  if (vols.length === 0) throw new Error("还没有卷骨架，先生成全书大纲");

  for (const v of vols) {
    if (v.has_detail) continue;
    if (signal?.aborted) throw new Error("已停止");
    onProgress({
      message: `进入第 ${v.idx} 卷（第 ${v.from_chapter}–${v.to_chapter} 章），卷纲缺失，自动生成中…`,
      done,
      total,
    });
    await generateVolumeOutline(projectId, v.idx, db, signal);
  }
}
