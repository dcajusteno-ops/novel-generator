import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { chaptersAlignmentForProject, opMatchesKey, writtenChaptersOf, type ChaptersAlignment } from "./align.ts";
import { now } from "../util/id.ts";

/**
 * 章纲「一键修复」。
 *
 * 对齐检查会报出两类事：某章该埋的伏笔没埋（硬伤）、某章跟本卷节拍对不上（提醒）。
 * 这里只处理能确定修的那一类——伏笔错位：
 *
 * - 章节正文还没写 → 直接把缺的 plant / payoff 补进这章的 foreshadowOps（不改章纲内容，只补一条操作，
 *   等这章真正写正文时伏笔自然落进去）；
 * - 章节正文已经写了 → 过去改不了，把这条伏笔顺延到后面第一个没写正文的章，并在伏笔计划里留一条说明；
 *   实在没有可写的章了就标成 dropped（承认这条计划作废）。
 *
 * 全程不调模型，点一下就能生效。节拍类提醒不改：那是有意为之的自由度。
 */

type Row = { chapter_idx: number; foreshadow_ops_json: string | null };
type Op = { key: string; action: string };
type FsRow = { key: string; title: string; plant_chapter: number | null; due_chapter: number | null };

export interface ChapterFixResult {
  /** 补进了章纲的伏笔操作条数 */
  patched: number;
  /** 因为正文已写、顺延到后面章节的伏笔条数 */
  replanted: number;
  /** 没有可写章节、计划作废的伏笔条数 */
  dropped: number;
  /** 每处改动的说明，给页面展示 */
  details: string[];
  /** 修完重新算一遍的对齐结果 */
  alignment: ChaptersAlignment;
}

function parse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function nextUnwritten(from: number, written: Set<number>, maxChapter: number): number | null {
  for (let i = from; i <= maxChapter; i++) if (!written.has(i)) return i;
  return null;
}

export function applyChapterFix(projectId: string, db: Db = ensureMigrated()): ChapterFixResult {
  const written = writtenChaptersOf(projectId, db);
  const rows = db
    .prepare(`SELECT chapter_idx, foreshadow_ops_json FROM outline_chapter WHERE project_id = ? ORDER BY chapter_idx`)
    .all(projectId) as Row[];
  const byIdx = new Map(rows.map((r) => [r.chapter_idx, parse<Op[]>(r.foreshadow_ops_json, [])]));

  const volRow = db
    .prepare(`SELECT MAX(to_chapter) AS m FROM outline_volume WHERE project_id = ?`)
    .get(projectId) as { m: number | null } | undefined;
  const targetRow = db.prepare(`SELECT target_chapters FROM project WHERE id = ?`).get(projectId) as
    | { target_chapters: number }
    | undefined;
  const maxChapter = volRow?.m ?? targetRow?.target_chapters ?? 0;

  const foreshadows = db
    .prepare(`SELECT key, title, plant_chapter, due_chapter FROM foreshadow WHERE project_id = ?`)
    .all(projectId) as FsRow[];

  let patched = 0;
  let replanted = 0;
  let dropped = 0;
  const details: string[] = [];
  const t = now();

  // 只补已有的章纲行：还没生成章纲的章节不落笔，等那批章纲生成时会按计划自动带上
  const addOp = (chapterIdx: number, key: string, action: "plant" | "payoff") => {
    const ops = byIdx.get(chapterIdx);
    if (!ops) return false;
    if (ops.some((o) => o.action === action && opMatchesKey(o.key, key))) return false;
    byIdx.set(chapterIdx, [...ops, { key, action }]);
    patched++;
    return true;
  };

  // 先按「计划该埋/该收」逐条核对，缺的要么补进本章，要么顺延
  for (const f of foreshadows) {
    const label = () => `「${f.title || f.key}」`;
    if (f.plant_chapter != null && f.plant_chapter > 0) {
      const ops = byIdx.get(f.plant_chapter) ?? [];
      const planted = ops.some((o) => o.action === "plant" && opMatchesKey(o.key, f.key));
      if (!planted) {
        if (!written.has(f.plant_chapter)) {
          if (addOp(f.plant_chapter, f.key, "plant")) {
            details.push(`第 ${f.plant_chapter} 章补进 plant ${label()}`);
          }
        } else {
          const to = nextUnwritten(f.plant_chapter + 1, written, maxChapter);
          if (to == null) {
            db.prepare(`UPDATE foreshadow SET status = 'abandoned', note = ?, updated_at = ? WHERE project_id = ? AND key = ?`).run(
              `原计划第 ${f.plant_chapter} 章埋，但该章正文已定稿且后面没有可写章节，计划作废`,
              t,
              projectId,
              f.key,
            );
            dropped++;
            details.push(`${label()} 顺延不到可写章节，标记为作废`);
          } else {
            db.prepare(
              `UPDATE foreshadow SET plant_chapter = ?, note = ?, updated_at = ? WHERE project_id = ? AND key = ?`,
            ).run(
              to,
              `原计划第 ${f.plant_chapter} 章埋，该章正文已定稿，顺延到第 ${to} 章`,
              t,
              projectId,
              f.key,
            );
            addOp(to, f.key, "plant");
            replanted++;
            details.push(`${label()} 从第 ${f.plant_chapter} 章顺延到第 ${to} 章`);
          }
        }
      }
    }

    if (f.due_chapter != null && f.due_chapter > 0) {
      const ops = byIdx.get(f.due_chapter) ?? [];
      const paid = ops.some((o) => o.action === "payoff" && opMatchesKey(o.key, f.key));
      if (paid) continue;
      // 埋设还在后面（或还没埋）时，这次不收也算合理，交给后面的对齐检查
      const plantAt = (db.prepare(`SELECT plant_chapter FROM foreshadow WHERE project_id = ? AND key = ?`).get(projectId, f.key) as
        | { plant_chapter: number | null }
        | undefined)?.plant_chapter;
      if (plantAt != null && plantAt > f.due_chapter) continue;
      if (!written.has(f.due_chapter)) {
        if (addOp(f.due_chapter, f.key, "payoff")) {
          details.push(`第 ${f.due_chapter} 章补进 payoff ${label()}`);
        }
      } else {
        const to = nextUnwritten(f.due_chapter + 1, written, maxChapter);
        if (to == null) {
          details.push(`${label()} 的回收章已过，且后面没有可写章节，留给作者手动处理`);
        } else {
          db.prepare(
            `UPDATE foreshadow SET due_chapter = ?, note = ?, updated_at = ? WHERE project_id = ? AND key = ?`,
          ).run(to, `原定第 ${f.due_chapter} 章回收，该章正文已定稿，顺延到第 ${to} 章`, t, projectId, f.key);
          addOp(to, f.key, "payoff");
          replanted++;
          details.push(`${label()} 的回收从第 ${f.due_chapter} 章顺延到第 ${to} 章`);
        }
      }
    }
  }

  // 写回改动过的章纲
  const upd = db.prepare(`UPDATE outline_chapter SET foreshadow_ops_json = ?, updated_at = ? WHERE project_id = ? AND chapter_idx = ?`);
  for (const [chapterIdx, ops] of byIdx) {
    const before = rows.find((r) => r.chapter_idx === chapterIdx);
    const beforeOps = parse<Op[]>(before?.foreshadow_ops_json, []);
    if (ops.length !== beforeOps.length) upd.run(JSON.stringify(ops), t, projectId, chapterIdx);
  }

  return {
    patched,
    replanted,
    dropped,
    details: details.slice(0, 40),
    alignment: chaptersAlignmentForProject(projectId, db),
  };
}
