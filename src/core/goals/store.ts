import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now } from "../util/id.ts";

/**
 * 字数目标的生效方式：
 * - `soft`（默认）：写满「写到第 N 章」优先，到达字数目标只在进度里提示，不提前停机；
 * - `cap`：字数目标到达就停机（旧行为，用于控制预算）。
 */
export type WordsMode = "soft" | "cap";

export function normalizeWordsMode(v: unknown): WordsMode {
  return v === "cap" ? "cap" : "soft";
}

export interface WritingGoal {
  /** 写到第几章停止 */
  untilChapter: number;
  /** 全书目标字数，0 表示不设字数目标 */
  targetWords: number;
  /** 字数目标到达后怎么办；老数据没有这个字段，按 soft 处理 */
  wordsMode: WordsMode;
  updatedAt: number;
}

export interface WritingGoalPatch {
  untilChapter?: number;
  targetWords?: number;
  wordsMode?: WordsMode;
}

function key(projectId: string): string {
  return `writing_goal:${projectId}`;
}

export function getWritingGoal(projectId: string, db: Db = ensureMigrated()): WritingGoal | null {
  const row = db.prepare(`SELECT value_json FROM app_config WHERE key = ?`).get(key(projectId)) as unknown as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.value_json) as {
      untilChapter?: number;
      targetWords?: number;
      wordsMode?: string;
      updatedAt?: number;
    };
    const untilChapter = Math.floor(Number(v.untilChapter ?? 0));
    if (!Number.isFinite(untilChapter) || untilChapter < 1) return null;
    const words = Math.floor(Number(v.targetWords ?? 0));
    return {
      untilChapter,
      targetWords: Number.isFinite(words) && words > 0 ? words : 0,
      wordsMode: normalizeWordsMode(v.wordsMode),
      updatedAt: Number(v.updatedAt ?? 0),
    };
  } catch {
    return null;
  }
}

export function saveWritingGoal(
  projectId: string,
  patch: WritingGoalPatch,
  db: Db = ensureMigrated(),
): WritingGoal {
  const prev = getWritingGoal(projectId, db);
  const untilChapter = Math.floor(Number(patch.untilChapter ?? prev?.untilChapter ?? 1));
  const targetWords = Math.floor(Number(patch.targetWords ?? prev?.targetWords ?? 0));
  const goal: WritingGoal = {
    untilChapter: Math.max(1, Number.isFinite(untilChapter) ? untilChapter : 1),
    targetWords: Number.isFinite(targetWords) && targetWords > 0 ? targetWords : 0,
    wordsMode: normalizeWordsMode(patch.wordsMode ?? prev?.wordsMode),
    updatedAt: now(),
  };
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key(projectId), JSON.stringify(goal), goal.updatedAt);
  return goal;
}
