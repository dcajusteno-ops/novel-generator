import type { Db } from "../db/driver.ts";
import { policyOf, type CommercialIntensity } from "../skills/merge.ts";

/**
 * 单章字数预算的唯一权威。
 *
 * 之前有两条互相打架的字数标准：project.chapter_words 与商业强度 policy.words，
 * 写作取 max(两者)，结果 1500 字目标被抬到 2000+，又没有上限执行，实测长到 3 倍。
 * 现在 target 只由「章纲预算 > 项目配置 > 档位中值」决定，policy 只在两者都缺失时兜底。
 */
export interface ChapterBudget {
  target: number;
  softMin: number;
  softMax: number;
  hardMax: number;
}

const MIN_TARGET = 600;
/** 单章字数上限：zod 的 wordBudget 上限必须跟着它走，否则 6000 字项目生成章纲会被 schema 挡下 */
export const MAX_TARGET = 8000;

export function clampChapterWords(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(MAX_TARGET, Math.max(MIN_TARGET, n)));
}

export function resolveChapterBudget(projectId: string, chapterIdx: number, db: Db): ChapterBudget {
  const oc = db
    .prepare(`SELECT word_budget FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { word_budget: number | null } | undefined;
  const pj = db
    .prepare(`SELECT chapter_words FROM project WHERE id = ?`)
    .get(projectId) as unknown as { chapter_words: number | null } | undefined;
  const st = db
    .prepare(`SELECT commercial_intensity FROM style_profile WHERE project_id = ?`)
    .get(projectId) as unknown as { commercial_intensity: string | null } | undefined;

  const fallbackWords = policyOf((st?.commercial_intensity ?? "strong") as CommercialIntensity).words;
  const fallback = Math.round((fallbackWords[0] + fallbackWords[1]) / 2);
  const raw = Number(oc?.word_budget ?? 0) > 0 ? Number(oc!.word_budget) : Number(pj?.chapter_words ?? 0) > 0 ? Number(pj!.chapter_words) : fallback;
  const target = clampChapterWords(raw) || clampChapterWords(fallback);
  return {
    target,
    softMin: Math.round(target * 0.9),
    softMax: Math.round(target * 1.15),
    hardMax: Math.max(Math.round(target * 1.35), target + 300),
  };
}

/** 供提示词展示：一行说清目标和允许范围 */
export function describeBudget(b: ChapterBudget): string {
  return `目标 ${b.target} 字（允许 ${b.softMin}–${b.softMax} 字；超过 ${b.hardMax} 字会被压缩或退回）`;
}
