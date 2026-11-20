import type { Db } from "../driver.ts";
import { ensureMigrated } from "../migrate.ts";
import { now } from "../../util/id.ts";
import type { CommercialIntensity } from "../../skills/merge.ts";

export interface BriefRow {
  project_id: string;
  step: number;
  step_state_json: string | null;
  status: "draft" | "confirmed" | "reopened";
  channel: string | null;
  genre: string | null;
  sub_genre: string | null;
  tone: string | null;
  scale: "serial" | "short";
  target_chapters: number | null;
  chapter_words: number | null;
  commercial_intensity: CommercialIntensity;
  protagonist_seed_json: string | null;
  gf_preference_json: string | null;
  hook_preference_json: string | null;
  must_have_json: string | null;
  avoid_json: string | null;
  free_text: string | null;
  revision: number;
  confirmed_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface ProtagonistSeed {
  /** 用户指定的主角姓名：一旦填写，全书所有产出都必须原样使用 */
  name?: string;
  archetype?: string;
  flaw?: string;
  bottomLine?: string;
  pov?: string;
  want?: string;
}

export interface GfPreference {
  type?: string;
  name?: string;
  style?: string;
}

export interface BriefData {
  step: number;
  status: BriefRow["status"];
  channel: string;
  genre: string;
  subGenre: string;
  tone: string;
  scale: "serial" | "short";
  targetChapters: number;
  chapterWords: number;
  commercialIntensity: CommercialIntensity;
  protagonistSeed: ProtagonistSeed;
  gfPreference: GfPreference;
  hookPreference: string[];
  mustHave: string[];
  avoid: string[];
  freeText: string;
  revision: number;
  confirmedAt: number | null;
}

export const TOTAL_STEPS = 6;

export function toBriefData(row: BriefRow): BriefData {
  const parse = <T>(s: string | null, fallback: T): T => {
    if (!s) return fallback;
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  };
  return {
    step: row.step,
    status: row.status,
    channel: row.channel ?? "",
    genre: row.genre ?? "",
    subGenre: row.sub_genre ?? "",
    tone: row.tone ?? "",
    scale: row.scale,
    targetChapters: row.target_chapters ?? 60,
    chapterWords: row.chapter_words ?? 2300,
    commercialIntensity: row.commercial_intensity,
    protagonistSeed: parse<ProtagonistSeed>(row.protagonist_seed_json, {}),
    gfPreference: parse<GfPreference>(row.gf_preference_json, {}),
    hookPreference: parse<string[]>(row.hook_preference_json, []),
    mustHave: parse<string[]>(row.must_have_json, []),
    avoid: parse<string[]>(row.avoid_json, []),
    freeText: row.free_text ?? "",
    revision: row.revision,
    confirmedAt: row.confirmed_at,
  };
}

export function ensureBrief(projectId: string, db: Db = ensureMigrated()): BriefRow {
  const hit = db.prepare(`SELECT * FROM project_brief WHERE project_id = ?`).get(projectId) as unknown as
    | BriefRow
    | undefined;
  if (hit) return hit;
  const t = now();
  db.prepare(
    `INSERT INTO project_brief (project_id, step, status, commercial_intensity, scale, revision, created_at, updated_at)
     VALUES (?, 1, 'draft', 'strong', 'serial', 0, ?, ?)`,
  ).run(projectId, t, t);
  return db.prepare(`SELECT * FROM project_brief WHERE project_id = ?`).get(projectId) as unknown as BriefRow;
}

/** 只允许改白名单字段，防止前端塞进任意列名 */
const COLUMN_MAP: Record<string, string> = {
  step: "step",
  stepState: "step_state_json",
  channel: "channel",
  genre: "genre",
  subGenre: "sub_genre",
  tone: "tone",
  scale: "scale",
  targetChapters: "target_chapters",
  chapterWords: "chapter_words",
  commercialIntensity: "commercial_intensity",
  protagonistSeed: "protagonist_seed_json",
  gfPreference: "gf_preference_json",
  hookPreference: "hook_preference_json",
  mustHave: "must_have_json",
  avoid: "avoid_json",
  freeText: "free_text",
};

const JSON_FIELDS = new Set([
  "stepState",
  "protagonistSeed",
  "gfPreference",
  "hookPreference",
  "mustHave",
  "avoid",
]);

export function patchBrief(
  projectId: string,
  patch: Record<string, unknown>,
  db: Db = ensureMigrated(),
): BriefRow {
  ensureBrief(projectId, db);
  const sets: string[] = [];
  const vals: (string | number)[] = [];

  for (const [k, v] of Object.entries(patch)) {
    const col = COLUMN_MAP[k];
    if (!col) continue;
    sets.push(`${col} = ?`);
    if (v === null || v === undefined) {
      vals.push("");
    } else if (JSON_FIELDS.has(k)) {
      vals.push(JSON.stringify(v));
    } else if (typeof v === "number") {
      vals.push(v);
    } else {
      vals.push(String(v));
    }
  }
  if (sets.length === 0) return ensureBrief(projectId, db);

  db.prepare(`UPDATE project_brief SET ${sets.join(", ")}, updated_at = ? WHERE project_id = ?`).run(
    ...vals,
    now(),
    projectId,
  );
  return ensureBrief(projectId, db);
}

/** 缺什么 —— 用于第 6 步的前置校验与"下一步"文案 */
export function briefMissing(data: BriefData): string[] {
  const miss: string[] = [];
  if (!data.channel) miss.push("频道");
  if (!data.genre) miss.push("题材");
  if (!data.targetChapters) miss.push("目标章数");
  if (!data.protagonistSeed?.archetype) miss.push("主角原型");
  if (!data.gfPreference?.type) miss.push("金手指类型");
  if (data.hookPreference.length === 0) miss.push("爽点偏好");
  return miss;
}

export function confirmBrief(projectId: string, db: Db = ensureMigrated()): BriefRow {
  const row = ensureBrief(projectId, db);
  const data = toBriefData(row);
  const miss = briefMissing(data);
  if (miss.length) throw new Error(`立项未完成，还缺：${miss.join("、")}`);

  const t = now();
  db.prepare(
    `UPDATE project_brief
        SET status = 'confirmed', revision = revision + 1, confirmed_at = ?, updated_at = ?
      WHERE project_id = ?`,
  ).run(t, t, projectId);

  db.prepare(
    `UPDATE project SET channel = ?, genre = ?, sub_genre = ?, target_chapters = ?, chapter_words = ?,
            status = 'setup', phase = 'overview', updated_at = ?
      WHERE id = ?`,
  ).run(
    data.channel,
    data.genre,
    data.subGenre || null,
    data.targetChapters,
    data.chapterWords,
    t,
    projectId,
  );

  db.prepare(
    `INSERT INTO style_profile (project_id, commercial_intensity, tone, long_short_ratio, avg_para_len, opening_mode, taboo_json, updated_at)
     VALUES (?, ?, ?, 1.0, 45, 'conflict', '[]', ?)
     ON CONFLICT(project_id) DO UPDATE SET commercial_intensity = excluded.commercial_intensity, tone = excluded.tone, updated_at = excluded.updated_at`,
  ).run(projectId, data.commercialIntensity, data.tone || "terse", t);

  return ensureBrief(projectId, db);
}

export function reopenBrief(projectId: string, db: Db = ensureMigrated()): BriefRow {
  const t = now();
  db.prepare(
    `UPDATE project_brief SET status = 'reopened', revision = revision + 1, updated_at = ? WHERE project_id = ?`,
  ).run(t, projectId);
  return ensureBrief(projectId, db);
}

/** 用户指定的主角姓名；未填写时返回空串（由 AI 命名） */
export function getProtagonistName(projectId: string, db: Db = ensureMigrated()): string {
  const row = db
    .prepare(`SELECT protagonist_seed_json FROM project_brief WHERE project_id = ?`)
    .get(projectId) as unknown as { protagonist_seed_json: string | null } | undefined;
  if (!row?.protagonist_seed_json) return "";
  try {
    const seed = JSON.parse(row.protagonist_seed_json) as ProtagonistSeed;
    return (seed.name ?? "").trim();
  } catch {
    return "";
  }
}
