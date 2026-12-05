import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { renderStageSkills } from "../skills/loader.ts";
import {
  foreshadowActionSchema,
  paceSchema,
  settingTypeSchema,
} from "../schema/tolerant.ts";
import { renderCraftForProject } from "../craft/retrieval.ts";
import { styleBlockForProject } from "../samples/store.ts";
import { renderVolumeBridge } from "./bridge.ts";
import { getProject } from "../db/repos/project.ts";
import { getProtagonistName } from "../db/repos/brief.ts";
import { genreContract } from "../recipes/context.ts";
import { recordWatchHashes } from "../stages/state.ts";
import {
  bookContractSchema,
  getContract,
  persistContract,
  renderBookContract,
  renderVolumeContractEnd,
  validateBookContract,
  validateVolumeContract,
  volumeContractSchema,
  type BookContract,
  type VolumeContract,
} from "./contract.ts";
import { syncStoryFacts } from "../story/facts.ts";
import {
  opMatchesKey,
  requiredForeshadowOps,
  writtenChaptersOf,
  validateVolumeAgainstBook,
  validateVolumeCandidate,
} from "./align.ts";

/** 把对齐偏差整理成「重新生成时要交给模型的问题清单」；没有卷纲这类提示不算问题 */
export function formatPriorIssues(issues: { level: string; message: string }[], max = 8): string[] {
  return issues
    .filter((i) => i.level === "warn" || i.level === "error")
    .map((i) => i.message)
    .filter((m) => !m.includes("还没有卷纲"))
    .slice(0, max);
}

/**
 * 全书卷数上限。按约 15 章/卷折算，120 卷 ≈ 1800 章。
 * 提高到 120 是因为 60 卷只能覆盖 900 章，想写千章以上的书会被卡在大纲这一步。
 * 超过 1800 章建议拆成几本书（单本 JSON 大纲会大到影响模型输出质量）。
 */
export const MAX_VOLUMES = 120;

/** 单本书可规划的最大章数（与 MAX_VOLUMES × 15 保持一致） */
export const MAX_CHAPTERS = MAX_VOLUMES * 15;

/**
 * 单次规划时让模型给出的卷数上限。
 * 卷数越多，一次返回的 JSON 越大；deepseek-chat 单次输出上限 8192 token，
 * 120 卷的大纲会被截断。所以「schema 允许 120 卷」但「一次只规划到 60 卷」，
 * 靠把每卷拉长到约 30 章来覆盖 1800 章。
 */
export const MAX_PLAN_VOLUMES = 60;

/** 按目标章数折算卷数：约 15 章一卷，最多一次规划 MAX_PLAN_VOLUMES 卷（500 章 → 33 卷，1800 章 → 60 卷 × 30 章） */
export function volumePlanFor(targetChapters: number): number {
  const t = Number.isFinite(targetChapters) && targetChapters > 0 ? targetChapters : 1;
  return Math.min(MAX_PLAN_VOLUMES, Math.max(1, Math.round(t / 15)));
}

const actSchema = z.object({
  name: z.string().min(2).max(20),
  goal: z.string().min(6).max(100),
  turn: z.string().min(6).max(120),
});

const characterArcSchema = z.object({
  name: z.string().min(1).max(20),
  role: z.string().min(1).max(20),
  want: z.string().min(2).max(60),
  flaw: z.string().min(2).max(60),
  arc: z.string().min(6).max(120),
});

const factionSchema = z.object({
  name: z.string().min(2).max(20),
  goal: z.string().min(4).max(80),
  resource: z.string().min(2).max(60),
  conflict: z.string().min(4).max(100),
});

const subplotSchema = z.object({
  name: z.string().min(2).max(20),
  setup: z.string().min(4).max(80),
  payoff: z.string().min(4).max(80),
  volumes: z.array(z.number().int().min(1).max(MAX_VOLUMES)).max(MAX_VOLUMES).optional(),
});

const turningPointSchema = z.object({
  volumeIdx: z.number().int().min(1).max(MAX_VOLUMES),
  event: z.string().min(4).max(100),
  impact: z.string().min(4).max(100),
});

const powerProgressionSchema = z.object({
  volumeIdx: z.number().int().min(1).max(MAX_VOLUMES),
  gain: z.string().min(2).max(60),
  cost: z.string().min(2).max(60),
});

const pacingSchema = z.object({
  volumeIdx: z.number().int().min(1).max(MAX_VOLUMES),
  pace: paceSchema,
  note: z.string().min(2).max(80),
});

/** 全书级详细契约：贯穿全文，不只是简介 */
export const bookDetailSchema = z.object({
  readerPromise: z.string().min(6).max(120),
  coreConflict: z.string().min(8).max(120),
  protagonistArc: z.string().min(10).max(200),
  worldStakes: z.string().min(8).max(200),
  emotionalLine: z.string().min(8).max(150),
  openingPromise: z.string().min(8).max(150),
  midpoint: z.string().min(8).max(150),
  climax: z.string().min(8).max(150),
  darkNight: z.string().min(8).max(150),
  characterArcs: z.array(characterArcSchema).max(8),
  factions: z.array(factionSchema).max(8),
  subplots: z.array(subplotSchema).max(8),
  // 卷越多，这三张表越会按卷展开：上限必须跟着卷数走，不然 33 卷的书会被 10 条卡死
  turningPoints: z.array(turningPointSchema).max(MAX_VOLUMES),
  powerProgression: z.array(powerProgressionSchema).max(MAX_VOLUMES),
  pacingPlan: z.array(pacingSchema).max(MAX_VOLUMES),
  taboos: z.array(z.string().min(2).max(60)).max(8),
  /** 全书设定契约：数值基线、阶位阶梯、关键物品、倒计时、主角名 */
  contract: bookContractSchema.optional(),
});

export type BookOutlineDetail = z.infer<typeof bookDetailSchema>;

const subplotThreadSchema = z.object({
  name: z.string().min(2).max(20),
  action: foreshadowActionSchema,
  note: z.string().min(2).max(120).optional(),
});

const relationshipChangeSchema = z.object({
  characters: z.array(z.string().min(1).max(20)).min(2).max(4),
  change: z.string().min(4).max(80),
});

const newSettingSchema = z.object({
  name: z.string().min(2).max(20),
  type: settingTypeSchema,
  constraint: z.string().min(4).max(80),
});

/** 单卷详细契约：赌注、支线、关系、力量、新设定、交接 */
export const volumeDetailSchema = z.object({
  stakes: z.string().min(6).max(120),
  subplotThreads: z.array(subplotThreadSchema).max(5),
  relationshipChanges: z.array(relationshipChangeSchema).max(5),
  powerChange: z.string().min(6).max(240),
  newSettings: z.array(newSettingSchema).max(5),
  pacingPlan: z.string().min(6).max(300),
  mustNotHappen: z.array(z.string().min(2).max(120)).max(5),
  handoffToNext: z.string().min(6).max(150),
  /** 本卷资源契约：数值起止与收支、物品变化、阶位、倒计时 */
  resourcePlan: volumeContractSchema.optional(),
});

export type VolumeOutlineDetail = z.infer<typeof volumeDetailSchema>;

/** 全书大纲：只做书级内容，不掺单卷细节 */
export const bookOutlineSchema = z.object({
  logline: z.string().min(10).max(120),
  theme: z.string().min(2).max(60),
  ending: z.string().min(6).max(120),
  acts: z.array(actSchema).min(1).max(5),
  volumes: z
    .array(
      z.object({
        idx: z.number().int().min(1).max(MAX_VOLUMES),
        title: z.string().min(2).max(20),
        fromChapter: z.number().int().min(1),
        toChapter: z.number().int().min(1),
        goal: z.string().min(4).max(80),
      }),
    )
    .min(1)
    .max(MAX_VOLUMES),
  foreshadowPlan: z
    .array(
      z.object({
        key: z.string().min(2).max(20),
        plantAt: z.number().int().min(1),
        dueAt: z.number().int().min(1),
        note: z.string().max(60).optional(),
      }),
    )
    .max(20),
  detail: bookDetailSchema,
});

export type BookOutlinePayload = z.infer<typeof bookOutlineSchema>;

/** 兼容旧引用：旧版把全书与卷纲合在一起，现在等同全书大纲 */
export const outlineSchema = bookOutlineSchema;
export type OutlinePayload = BookOutlinePayload;

/** 单卷卷纲：只做这一卷的目标、冲突、节拍、高潮与代价 */
export const volumeOutlineSchema = z.object({
  goal: z.string().min(6).max(120),
  coreConflict: z.string().min(6).max(120),
  beats: z
    .array(
      z.object({
        title: z.string().min(2).max(20),
        summary: z.string().min(8).max(120),
        chapterHint: z.number().int().min(1).optional(),
      }),
    )
    .min(3)
    .max(8),
  climax: z.string().min(8).max(160),
  escalation: z.string().min(4).max(200),
  cast: z.array(z.string().min(1).max(12)).max(8),
  // 上限要够大：卷内可能同时要 plant 多条、再给几条 payoff/advance。
  // 卡上限时模型会静默丢条，表现为「按计划该埋的伏笔没有 plant」，所以给到 40。
  foreshadowOps: z
    .array(z.object({ key: z.string().min(2).max(30), action: foreshadowActionSchema }))
    .max(40)
    .optional(),
  endingState: z.string().min(4).max(240),
  detail: volumeDetailSchema,
});

export type VolumeOutlinePayload = z.infer<typeof volumeOutlineSchema>;

export interface OutlineIssue {
  level: "error" | "warn";
  message: string;
  volumeIdx?: number;
}

export function validateBookOutline(p: BookOutlinePayload, targetChapters: number): OutlineIssue[] {
  const out: OutlineIssue[] = [];
  const vols = [...p.volumes].sort((a, b) => a.fromChapter - b.fromChapter);

  if (vols.length === 0) out.push({ level: "error", message: "没有任何一卷" });
  if (vols[0] && vols[0].fromChapter !== 1) {
    out.push({ level: "error", message: `第一卷应从第 1 章开始，实际是第 ${vols[0].fromChapter} 章` });
  }
  for (let i = 1; i < vols.length; i++) {
    if (vols[i].fromChapter !== vols[i - 1].toChapter + 1) {
      out.push({
        level: "error",
        message: `第 ${vols[i].idx} 卷起点 ${vols[i].fromChapter} 与上一卷终点 ${vols[i - 1].toChapter} 不连续`,
      });
    }
  }
  const last = vols[vols.length - 1];
  if (last && last.toChapter < targetChapters) {
    out.push({ level: "warn", message: `最后一卷只到第 ${last.toChapter} 章，目标是 ${targetChapters} 章` });
  }
  for (const v of vols) {
    if (v.toChapter <= v.fromChapter) {
      out.push({ level: "error", message: `第 ${v.idx} 卷区间不合法`, volumeIdx: v.idx });
    }
  }
  if (vols.length > 1 && p.acts.length < 2) {
    out.push({ level: "warn", message: `全书有 ${vols.length} 卷，但只有 ${p.acts.length} 幕；建议至少三幕` });
  }

  const due = p.foreshadowPlan.filter((f) => f.dueAt <= targetChapters).length;
  if (p.foreshadowPlan.length > 0 && due === 0) {
    out.push({ level: "warn", message: "伏笔全部埋在目标章数之后，等于没有回收" });
  }
  if (p.foreshadowPlan.length < 4 && targetChapters >= 40) {
    out.push({ level: "warn", message: `只有 ${p.foreshadowPlan.length} 条伏笔，长篇建议 8 条以上` });
  }
  return out;
}

export function validateVolumeOutline(
  p: VolumeOutlinePayload,
  vol: { idx: number; fromChapter: number; toChapter: number },
): OutlineIssue[] {
  const out: OutlineIssue[] = [];
  if (p.beats.length < 3) {
    out.push({ level: "error", message: `第 ${vol.idx} 卷只有 ${p.beats.length} 个关键节拍，至少 3 个`, volumeIdx: vol.idx });
  }
  const seen = new Set<string>();
  for (const b of p.beats) {
    const key = b.title.replace(/[，。、；\s]/g, "");
    if (seen.has(key)) {
      out.push({ level: "warn", message: `第 ${vol.idx} 卷节拍「${b.title}」重复`, volumeIdx: vol.idx });
    }
    seen.add(key);
    if (b.chapterHint && (b.chapterHint < vol.fromChapter || b.chapterHint > vol.toChapter)) {
      out.push({
        level: "warn",
        message: `第 ${vol.idx} 卷节拍「${b.title}」的章节提示 ${b.chapterHint} 不在 ${vol.fromChapter}–${vol.toChapter} 章内`,
        volumeIdx: vol.idx,
      });
    }
  }
  if (p.coreConflict.trim() === p.goal.trim()) {
    out.push({ level: "warn", message: `第 ${vol.idx} 卷的核心冲突和目标写成了同一句`, volumeIdx: vol.idx });
  }
  return out;
}

export interface BookOutlineState {
  logline: string;
  theme: string;
  ending: string;
  acts: { name: string; goal: string; turn: string }[];
  detail: BookOutlineDetail | null;
  generatedAt: number | null;
}

export interface VolumeOutlineState {
  volumeIdx: number;
  goal: string;
  coreConflict: string;
  beats: { title: string; summary: string; chapterHint?: number }[];
  climax: string;
  escalation: string;
  cast: string[];
  foreshadowOps: { key: string; action: "plant" | "advance" | "payoff" }[];
  endingState: string;
  detail: VolumeOutlineDetail | null;
  status: string;
  generatedAt: number | null;
}

export interface OutlineState {
  book: BookOutlineState | null;
  volumes: {
    idx: number;
    title: string;
    fromChapter: number;
    toChapter: number;
    goal: string;
    hasDetail: boolean;
    detailStatus: string | null;
  }[];
  volumeOutlines: VolumeOutlineState[];
  foreshadows: { key: string; plantAt: number; dueAt: number; note?: string }[];
  issues: OutlineIssue[];
  generatedAt: number | null;
  /** 旧版合并大纲：没有 book_outline，只有 outline_volume */
  legacy: boolean;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface VolumeRow {
  idx: number;
  title: string;
  from_chapter: number;
  to_chapter: number;
  goal: string;
  conflict_escalation: string | null;
  climax_json: string | null;
  arc_json: string | null;
  beats_json: string | null;
  created_at: number;
  updated_at: number;
}

function legacyHasDetail(v: VolumeRow): boolean {
  const climax = parseJson<{ climax?: string }>(v.climax_json, {}).climax ?? "";
  const beats = parseJson<unknown[]>(v.beats_json, []);
  return climax.trim().length > 0 || (Array.isArray(beats) && beats.length > 0);
}

export function getOutline(projectId: string, db: Db = ensureMigrated()): OutlineState {
  const bookRow = db
    .prepare(`SELECT logline, theme, ending, acts_json, created_at, updated_at FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as
    | { logline: string; theme: string; ending: string; acts_json: string; created_at: number; updated_at: number }
    | undefined;

  const rows = db
    .prepare(
      `SELECT idx, title, from_chapter, to_chapter, goal, conflict_escalation,
              climax_json, arc_json, beats_json, created_at, updated_at
         FROM outline_volume WHERE project_id = ? ORDER BY idx`,
    )
    .all(projectId) as unknown as VolumeRow[];

  const detailRows = db
    .prepare(
      `SELECT volume_idx, goal, core_conflict, beats_json, climax, escalation,
              cast_json, foreshadow_ops_json, ending_state, status, created_at, updated_at
         FROM volume_outline WHERE project_id = ? ORDER BY volume_idx`,
    )
    .all(projectId) as unknown as {
    volume_idx: number;
    goal: string;
    core_conflict: string;
    beats_json: string;
    climax: string;
    escalation: string;
    cast_json: string;
    foreshadow_ops_json: string;
    ending_state: string;
    status: string;
    created_at: number;
    updated_at: number;
  }[];

  const fs = db
    .prepare(`SELECT key, plant_chapter, due_chapter, note FROM foreshadow WHERE project_id = ? ORDER BY plant_chapter`)
    .all(projectId) as unknown as { key: string; plant_chapter: number; due_chapter: number | null; note: string | null }[];

  const bookDetailRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as unknown as { detail_json: string } | undefined;
  const parsedBookDetail = bookDetailRow ? bookDetailSchema.safeParse(parseJson(bookDetailRow.detail_json, {})) : null;
  const bookDetail = parsedBookDetail?.success ? parsedBookDetail.data : null;

  const volumeDetailRows = db
    .prepare(`SELECT volume_idx, detail_json FROM volume_outline_detail WHERE project_id = ? ORDER BY volume_idx`)
    .all(projectId) as unknown as { volume_idx: number; detail_json: string }[];
  const volumeDetailMap = new Map<number, VolumeOutlineDetail>();
  for (const row of volumeDetailRows) {
    const parsed = volumeDetailSchema.safeParse(parseJson(row.detail_json, {}));
    if (parsed.success) volumeDetailMap.set(row.volume_idx, parsed.data);
  }

  const detailMap = new Map(detailRows.map((d) => [d.volume_idx, d]));
  const legacy = !bookRow && rows.length > 0;

  const volumeOutlines: VolumeOutlineState[] = [];
  for (const d of detailRows) {
    volumeOutlines.push({
      volumeIdx: d.volume_idx,
      goal: d.goal,
      coreConflict: d.core_conflict,
      beats: parseJson(d.beats_json, []),
      climax: d.climax,
      escalation: d.escalation,
      cast: parseJson(d.cast_json, []),
      foreshadowOps: parseJson(d.foreshadow_ops_json, []),
      endingState: d.ending_state,
      detail: volumeDetailMap.get(d.volume_idx) ?? null,
      status: d.status,
      generatedAt: d.created_at,
    });
  }
  // 旧版数据：把 outline_volume 里的 climax/beats 当作卷纲展示，避免升级后看起来全空了
  if (legacy) {
    for (const v of rows) {
      if (detailMap.has(v.idx) || !legacyHasDetail(v)) continue;
      const climax = parseJson<{ climax?: string }>(v.climax_json, {}).climax ?? "";
      const beats = parseJson<Array<{ title?: string; summary?: string; chapterHint?: number }>>(v.beats_json, []);
      const arc = parseJson<{ coreConflict?: string; cast?: string[]; endingState?: string }>(v.arc_json, {});
      volumeOutlines.push({
        volumeIdx: v.idx,
        goal: v.goal,
        coreConflict: arc.coreConflict ?? "",
        beats: Array.isArray(beats) ? beats.map((b) => ({ title: b.title ?? "", summary: b.summary ?? "", chapterHint: b.chapterHint })) : [],
        climax,
        escalation: v.conflict_escalation ?? "",
        cast: Array.isArray(arc.cast) ? arc.cast : [],
        foreshadowOps: [],
        endingState: arc.endingState ?? "",
        detail: null,
        status: "legacy",
        generatedAt: v.created_at,
      });
    }
    volumeOutlines.sort((a, b) => a.volumeIdx - b.volumeIdx);
  }

  const volumes = rows.map((r) => {
    const detail = detailMap.get(r.idx);
    return {
      idx: r.idx,
      title: r.title,
      fromChapter: r.from_chapter,
      toChapter: r.to_chapter,
      goal: r.goal,
      hasDetail: Boolean(detail) || legacyHasDetail(r),
      detailStatus: detail?.status ?? (legacyHasDetail(r) ? "legacy" : null),
    };
  });

  const book: BookOutlineState | null = bookRow
    ? {
        logline: bookRow.logline,
        theme: bookRow.theme,
        ending: bookRow.ending,
        acts: parseJson(bookRow.acts_json, []),
        detail: bookDetail,
        generatedAt: bookRow.updated_at,
      }
    : legacy
      ? { logline: "", theme: "", ending: "", acts: [], detail: null, generatedAt: rows[0]?.created_at ?? null }
      : null;

  return {
    book,
    volumes,
    volumeOutlines,
    foreshadows: fs.map((f) => ({
      key: f.key,
      plantAt: f.plant_chapter,
      dueAt: f.due_chapter ?? 0,
      note: f.note ?? undefined,
    })),
    issues: [],
    generatedAt: bookRow?.updated_at ?? rows[0]?.created_at ?? null,
    legacy,
  };
}

function projectContext(projectId: string, db: Db) {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");

  const canon = db
    .prepare(`SELECT kind, key, value_json, evidence_quote FROM canon_constraint WHERE project_id = ? AND locked = 1 LIMIT 30`)
    .all(projectId) as unknown as { kind: string; key: string; value_json: string; evidence_quote: string | null }[];
  const canonText = canon
    .map((c) => `- [${c.kind}] ${c.key}：${c.value_json.slice(0, 140)}${c.evidence_quote ? `（原文「${c.evidence_quote}」）` : ""}`)
    .join("\n");

  const arcs = db
    .prepare(`SELECT kind, summary FROM story_arc WHERE project_id = ? ORDER BY ordinal`)
    .all(projectId) as unknown as { kind: string; summary: string }[];
  const arcText = arcs.map((a) => `- ${a.kind}：${a.summary}`).join("\n");
  const contract = genreContract(projectId, db);
  const protagonistName = getProtagonistName(projectId, db);

  return { project, canonText, arcText, contract, protagonistName };
}

function logUsage(db: Db, projectId: string, stage: string, u: { model: string; promptTokens: number; completionTokens: number; latencyMs: number }) {
  db.prepare(
    `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
     VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
  ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
}

/** 全书大纲：一句话故事、主题、结局方向、三幕、卷骨架、伏笔计划 */
export async function generateBookOutline(
  projectId: string,
  db: Db = ensureMigrated(),
): Promise<{ state: OutlineState; issues: OutlineIssue[] }> {
  const cfg = requireLlm(db);
  const { project, canonText, arcText, contract, protagonistName } = projectContext(projectId, db);

  const commits = db
    .prepare(`SELECT count(*) c FROM overview_commit WHERE project_id = ?`)
    .get(projectId) as unknown as { c: number };
  if (commits.c === 0) throw new Error("总览还没提交，先完成 13 块并提交");

  // 写作知识库：全书大纲阶段取结构类方法论（三幕、卷骨架、伏笔）
  const craftText = await renderCraftForProject(
    projectId,
    "outline",
    [project.genre, project.channel, arcText.slice(0, 200)].filter(Boolean).join(" "),
    db,
    700,
  );

  // 卷数按 15 章/卷折中，但不超过 MAX_VOLUMES（500 章 → 33 卷）
  const volumePlan = volumePlanFor(project.target_chapters);

  const systemPrompt = [
    "你是这本书的总策划。只做全书大纲：一句话故事、主题、结局方向、三幕结构、卷骨架（卷名/章节区间/一句话目标）、伏笔计划。",
    "不要写单卷细节（卷内节拍、人物调度、卷末高潮的具体执行），那是下一步「卷纲」的工作。",
    "只输出 JSON，不要解释。",
    "",
    "【硬规则】",
    `1. 卷区间必须从第 1 章连续覆盖到第 ${project.target_chapters} 章，不能有空档或重叠；每卷至少 3 章（toChapter > fromChapter）。卷数按体量取 ${volumePlan}：${project.target_chapters} 章的书正好 ${volumePlan} 卷（约 ${Math.ceil(project.target_chapters / volumePlan)} 章/卷），不要一章一卷，也不要超过 ${volumePlan} 卷。`,
    `1b. volumes 数组长度必须等于 ${volumePlan}，idx 从 1 连续递增到 ${volumePlan}；detail.turningPoints / powerProgression / pacingPlan 的 volumeIdx 只能取 1–${volumePlan}。`,
    "2. 每卷的一句话目标必须是「谁要什么、被什么挡住」，不能只写「成长」「逆袭」。",
    "3. 全书压力逐卷上升；每卷至少改变主角的实力/身份/势力/认知之一。",
    "4. 三幕结构必须对应卷：建置 / 对抗 / 解决，不能只列空标题。",
    "5. 伏笔计划 4–10 条，dueAt 必须真的能回收；不要全部堆在结尾。",
    "6. 必须承接已写正文：下面「已写正文契约」里的专名、金手指表现方式、已埋伏笔不得推翻。",
    "7. 必须遵守【题材契约】：不能把题材改成别的类型，也不能引入契约禁忌里的写法。",
    "7b. 如果给了【参考样书画像】：全书的切入角度、视角、节奏与卷名/章名的通俗度要贴着画像走，但剧情、人名、副本与桥段必须原创，不得复刻样书。",
    "8. 【详细度】这份大纲是贯穿全文的契约，不是简介。detail 里每个字段都要能直接指导卷纲/章纲；写具体事件、选择、代价，禁止空泛形容词。",
    "9. detail.characterArcs 至少覆盖主角 + 2 个关键配角；factions 至少 2 个；subplots 至少 2 条；turningPoints / powerProgression / pacingPlan 的 volumeIdx 必须都在 volumes 里。",
    "10. detail 必须与 logline / acts / volumes 一致；不要新增 volumes 里没有的卷。",
    "11. 【设定契约】detail.contract 必须写死全书共用的事实，供后续卷纲/章纲逐章对账：",
    "    - metrics：真正会反复变化的数值（积分/寿命/融合度/倒计时等），每条给 name/start，可选 min/max；初始值必须与金手指/世界设定一致。",
    "    - powerLadder：由低到高的阶位名，必须来自世界设定，不能自造。",
    "    - keyItems：贯穿全书的关键物品及初始状态。",
    "    - timeFrame.countdown：如果有总倒计时，写清名称与初始值。",
    "    - names.protagonist：与主角名完全一致。",
    "    - people：全书会反复登场的人物（name/role/aliases），名字一旦登记，正文不得再改称呼或新增别名。",
    "    - tasks：贯穿全书的任务/悬赏（key/goal/doneWhen），key 要短而唯一，后续章纲用它推进状态。",
    "",
    "【输出格式 · 七个键：logline/theme/ending/acts/volumes/foreshadowPlan/detail】",
    `{"logline":"...","theme":"...","ending":"...","acts":[{"name":"建置","goal":"...","turn":"..."}],"volumes":[{"idx":1,"title":"...","fromChapter":1,"toChapter":12,"goal":"..."}],"foreshadowPlan":[{"key":"...","plantAt":2,"dueAt":9}],"detail":{"readerPromise":"读者追这本书的具体承诺","coreConflict":"贯穿全书的对立：谁要什么、谁阻挡、为什么不能共存","protagonistArc":"主角从什么状态走到什么状态","worldStakes":"主角失败后世界/身边人会怎样","emotionalLine":"主要关系如何变化","openingPromise":"前三章给读者的承诺","midpoint":"全书中点发生什么、主角如何从被动转主动","climax":"全书高潮的对决与代价","darkNight":"主角最低谷失去什么","characterArcs":[{"name":"主角","role":"protagonist","want":"...","flaw":"...","arc":"...→..."}],"factions":[{"name":"...","goal":"...","resource":"...","conflict":"..."}],"subplots":[{"name":"...","setup":"...","payoff":"...","volumes":[1,3]}],"turningPoints":[{"volumeIdx":1,"event":"...","impact":"..."}],"powerProgression":[{"volumeIdx":1,"gain":"...","cost":"..."}],"pacingPlan":[{"volumeIdx":1,"pace":"fast","note":"..."}],"taboos":["全书不能出现的写法"],"contract":{"metrics":[{"name":"积分","start":1200,"min":0}],"powerLadder":["外门","内门","核心"],"keyItems":[{"name":"镇魂玺","initial":"遗失"}],"timeFrame":{"countdown":{"name":"寿元","start":30,"unit":"天"}},"names":{"protagonist":"主角名","aliases":[]},"people":[{"name":"沈昭","role":"主角","aliases":["阿昭"]},{"name":"周海","role":"反派","aliases":[]}],"tasks":[{"key":"清算周海","goal":"查清周海的罪证并让他付出代价","doneWhen":"周海认罪或被制服"}]}}}}`,
    "detail 是必填对象，不能省略；contract 也是 detail 的必填对象；数组里的每一项都必须是对象，不能只写字符串。",
    "volumes 的每一项必须是对象，不能只写数字；idx 从 1 开始递增。",
    "",
    renderStageSkills("outline"),
    ...(craftText ? ["", craftText] : []),
  ].join("\n");

  // 参考样书画像：绑定了样书才注入，让新书的「角度/卷骨架/标题法」贴着读者认可的样板走
  const styleText = styleBlockForProject(projectId, db);

  const userBase = [
    `书名：${project.title}`,
    `频道/题材：${project.channel} · ${project.genre}`,
    protagonistName ? `主角姓名（必须原样使用，不得改名）：${protagonistName}` : "",
    `目标：${project.target_chapters} 章`,
    "",
    contract,
    "",
    "【世界硬约束】",
    project.world_digest ?? "（无）",
    "",
    styleText ? `${styleText}\n` : "",
    "【主线与卖点】",
    arcText || "（无）",
    "",
    "【已写正文契约 · 最高优先级，不得违背】",
    canonText || "（正文还没写，暂无约束）",
    "",
    `请给出全书大纲、三幕结构、覆盖 1–${project.target_chapters} 章的卷骨架、结局方向与伏笔计划。`,
  ].join("\n");

  let value: z.infer<typeof bookOutlineSchema> | null = null;
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await callJson({
      cfg,
      schema: bookOutlineSchema,
      stage: "outline",
      maxTokens: 8192,
      temperature: 0.7,
      repairs: attempt === 0 ? 2 : 1,
      system: systemPrompt,
      user: userBase + (lastErr ? `\n\n【上一版不合格原因 · 必须全部修掉】\n${lastErr}\n请重新输出完整 JSON。` : ""),
      onUsage: (u) => logUsage(db, projectId, "outline", u),
    });
    value = r.value;

    const issues = validateBookOutline(value, project.target_chapters);
    const errors = issues.filter((i) => i.level === "error");
    const cErrors =
      errors.length === 0 && value.detail.contract
        ? validateBookContract(value.detail.contract, {
            title: project.title,
            protagonistName,
            worldDigest: project.world_digest,
          })
        : [];
    if (errors.length === 0 && cErrors.length === 0) {
      lastErr = "";
      break;
    }
    lastErr = [...errors.map((e) => e.message), ...cErrors].slice(0, 8).join("；");
    if (attempt === 1) throw new Error(`全书大纲不合格（已重试 2 次）：${lastErr}`);
  }
  if (!value) throw new Error("全书大纲生成失败");

  const issues = validateBookOutline(value, project.target_chapters);
  const errors = issues.filter((i) => i.level === "error");
  if (errors.length > 0) {
    throw new Error(`全书大纲不合格：${errors.map((e) => e.message).join("；")}`);
  }

  const t = now();
  tx(db, () => {
    const insB = db.prepare(
      `INSERT INTO book_outline (project_id, logline, theme, ending, acts_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         logline = excluded.logline, theme = excluded.theme, ending = excluded.ending,
         acts_json = excluded.acts_json, status = 'draft', updated_at = excluded.updated_at`,
    );
    insB.run(projectId, value.logline, value.theme, value.ending, JSON.stringify(value.acts), t, t);
    db.prepare(
      `INSERT INTO book_outline_detail (project_id, detail_json, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET detail_json = excluded.detail_json, updated_at = excluded.updated_at`,
    ).run(projectId, JSON.stringify(value.detail), t, t);

    if (value.detail.contract) {
      persistContract(projectId, "book", 0, value.detail.contract, [], db);
      // 人物/物品/任务登记：后面写作与结算都按这份清单核对
      syncStoryFacts(projectId, db);
    }

    // 卷骨架变了，旧卷纲与旧章纲都不再可信；卷纲要逐卷重生成
    db.prepare(`DELETE FROM outline_volume WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM volume_outline WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM volume_outline_detail WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM project_stage_state WHERE project_id = ? AND stage = 'volume'`).run(projectId);

    const insV = db.prepare(
      `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, conflict_escalation,
        climax_json, arc_json, beats_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '{}', '{}', '[]', 'draft', ?, ?)`,
    );
    for (const v of value.volumes) {
      insV.run(ulid(), projectId, v.idx, v.title, v.fromChapter, v.toChapter, v.goal, t, t);
    }

    db.prepare(`DELETE FROM foreshadow WHERE project_id = ? AND status = 'planned'`).run(projectId);
    const insF = db.prepare(
      `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'medium', 'planned', ?, ?, ?)
       ON CONFLICT(project_id, key) DO UPDATE SET due_chapter = excluded.due_chapter, note = excluded.note, updated_at = excluded.updated_at`,
    );
    for (const f of value.foreshadowPlan) {
      insF.run(ulid(), projectId, f.key, f.key, f.plantAt, f.dueAt, f.note ?? null, t, t);
    }

    db.prepare(
      `INSERT INTO project_stage_state (project_id, stage, scope_key, status, confirmed_at, last_run_at, updated_at)
       VALUES (?, 'outline', '', 'done', ?, ?, ?)
       ON CONFLICT(project_id, stage, scope_key) DO UPDATE SET status='done', confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`,
    ).run(projectId, t, t, t);

    db.prepare(`UPDATE project SET phase = 'spine', updated_at = ? WHERE id = ?`).run(t, projectId);
  });

  recordWatchHashes(projectId, "outline", db);

  // 全书只有一卷时，合并生成不算错：直接补上这唯一一卷的卷纲
  if (value.volumes.length === 1) {
    try {
      const r = await generateVolumeOutline(projectId, value.volumes[0].idx, db);
      issues.push(...r.issues);
    } catch (e) {
      issues.push({ level: "warn", message: `卷纲自动生成失败：${(e as Error).message}` });
    }
  }

  return { state: getOutline(projectId, db), issues };
}

/** 兼容旧调用名：原 generateOutline 现在只生成全书大纲 */
export async function generateOutline(
  projectId: string,
  db: Db = ensureMigrated(),
): Promise<{ state: OutlineState; issues: OutlineIssue[] }> {
  return generateBookOutline(projectId, db);
}

/** 单卷卷纲：只生成指定卷的细节，不重写全书大纲 */
export async function generateVolumeOutline(
  projectId: string,
  volumeIdx: number,
  db: Db = ensureMigrated(),
  signal?: AbortSignal,
): Promise<{
  state: OutlineState;
  detail: VolumeOutlineState | null;
  issues: OutlineIssue[];
  priorIssues: string[];
  /** 模型漏写、由程序补上的伏笔操作条数（>0 说明这版是靠兜底补齐的） */
  autoAddedOps: number;
}> {
  const cfg = requireLlm(db);
  const { project, canonText, arcText, contract, protagonistName } = projectContext(projectId, db);

  const vol = db
    .prepare(
      `SELECT idx, title, from_chapter, to_chapter, goal, conflict_escalation,
              climax_json, arc_json, beats_json, created_at, updated_at
         FROM outline_volume WHERE project_id = ? AND idx = ?`,
    )
    .get(projectId, volumeIdx) as unknown as VolumeRow | undefined;
  if (!vol) throw new Error("还没有这一卷的骨架，先生成全书大纲");

  // 写作知识库：卷纲阶段取节奏/节拍/卷末高潮相关方法论
  const craftText = renderCraftForProject(
    projectId,
    "volume",
    [project.genre, vol.title, vol.goal].filter(Boolean).join(" "),
    db,
    700,
  );

  const allVols = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter, goal FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as unknown as { idx: number; title: string; from_chapter: number; to_chapter: number; goal: string }[];
  const total = allVols.length;
  const prev = allVols.find((v) => v.idx === volumeIdx - 1);
  const next = allVols.find((v) => v.idx === volumeIdx + 1);

  const book = db
    .prepare(`SELECT logline, theme, ending, acts_json FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as
    | { logline: string; theme: string; ending: string; acts_json: string }
    | undefined;
  const acts = parseJson<{ name: string; goal: string; turn: string }[]>(book?.acts_json, []);
  const bookDetailRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as unknown as { detail_json: string } | undefined;
  const parsedBookDetail = bookDetailRow
    ? bookDetailSchema.safeParse(parseJson(bookDetailRow.detail_json, {}))
    : null;
  const bd = parsedBookDetail?.success ? parsedBookDetail.data : null;
  const bookText = book
    ? [
        `一句话故事：${book.logline}`,
        `主题：${book.theme}`,
        `结局方向：${book.ending}`,
        `三幕：\n${acts.map((a) => `- ${a.name}：${a.goal}（转折：${a.turn}）`).join("\n") || "（无）"}`,
        bd ? `读者承诺：${bd.readerPromise}` : "",
        bd ? `核心冲突：${bd.coreConflict}` : "",
        bd ? `主角弧：${bd.protagonistArc}` : "",
        bd ? `世界赌注：${bd.worldStakes}` : "",
        bd ? `情感线：${bd.emotionalLine}` : "",
        bd ? `全书中点：${bd.midpoint}` : "",
        bd ? `全书高潮：${bd.climax}` : "",
        bd && bd.characterArcs.length
          ? `主要角色弧：\n${bd.characterArcs.map((c) => `- ${c.name}（${c.role}）：想要 ${c.want}｜缺陷 ${c.flaw}｜${c.arc}`).join("\n")}`
          : "",
        bd && bd.subplots.length
          ? `全书支线：\n${bd.subplots.map((s) => `- ${s.name}：${s.setup} → ${s.payoff}${s.volumes?.length ? `（卷 ${s.volumes.join("、")}）` : ""}`).join("\n")}`
          : "",
        bd && bd.turningPoints.filter((x) => x.volumeIdx === volumeIdx).length
          ? `本卷转折点：\n${bd.turningPoints.filter((x) => x.volumeIdx === volumeIdx).map((x) => `- ${x.event} → ${x.impact}`).join("\n")}`
          : "",
        bd && bd.powerProgression.filter((x) => x.volumeIdx === volumeIdx).length
          ? `本卷力量变化：\n${bd.powerProgression.filter((x) => x.volumeIdx === volumeIdx).map((x) => `- 获得：${x.gain}｜代价：${x.cost}`).join("\n")}`
          : "",
        bd && bd.pacingPlan.filter((x) => x.volumeIdx === volumeIdx).length
          ? `本卷节奏：\n${bd.pacingPlan.filter((x) => x.volumeIdx === volumeIdx).map((x) => `- ${x.pace}：${x.note}`).join("\n")}`
          : "",
        bd && bd.taboos.length ? `全书禁忌：${bd.taboos.join("；")}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "（旧版大纲，没有独立的全书大纲；按卷骨架生成）";

  const volumeSystem = [
    `你是这本书的单卷结构编辑。只做第 ${volumeIdx} 卷《${vol.title}》的卷纲。`,
    "不要写全书三幕，不要写章纲，不要写正文；只把这一卷拆成可执行的卷内结构。",
    "只输出 JSON，不要解释。",
    "",
    "【硬规则】",
    `1. 本卷所有事件必须发生在第 ${vol.from_chapter}–${vol.to_chapter} 章内。`,
    "2. 目标必须写清「谁要什么、被什么挡住、失败会怎样」，不能只写「成长」「逆袭」。",
    "3. 3–8 个关键节拍，每个节拍必须推进冲突/关系/信息，不能重复同一种打脸。",
    "4. 卷末高潮必须有代价：主角赢了也要失去东西，不能是「达成目标」式平淡收尾。",
    "5. 压力必须比上一卷高；本卷结束必须改变主角的实力/身份/势力/认知之一。",
    "6. cast 只能用已登记人物；不要在卷纲里编造未登记的核心设定。",
    "7. 伏笔操作只使用全书伏笔计划里的 key，或明确 plant 新 key；不要凭空 payoff。",
    "8. 必须承接已写正文契约，不得推翻；必须遵守题材契约。",
    "9. detail 必须与全书大纲的 coreConflict / protagonistArc / worldStakes / subplots 对齐；本卷不能提前解决全书 climax。",
    "10. detail.subplotThreads 只推进本卷涉及的支线；newSettings 只列本卷首次出现且后文要用的设定；handoffToNext 必须能被下一卷直接接住。",
    "11. detail.resourcePlan 必填：本卷数值起止与收支必须自洽（start + income - spend = end），章号必须落在本卷；物品变化、阶位、倒计时也要写。",
    "12. 数值指标与阶位名只能来自【全书设定契约】；倒计时只能减少，除非明确写明重置。",
    "13. resourcePlan.items[].change 只能取 gain / lose / use / destroy / repair / keep（keep 表示这一卷一直持有、状态没变）；不要写别的词。",
    "14. foreshadowOps.key 必须原样照抄【伏笔计划】里的 key，不得改写；标了「本卷要埋」的必须有 plant，标了「本卷到期」的必须有 payoff。",
    "15. resourcePlan 的起点必须接上【上一卷卷末状态】：数值 start = 上一卷 end，阶位从上一卷末阶位继续，倒计时接着减少。",
    "16. 本卷前 1–2 章的节拍必须接住【上一卷怎么收的】里的卷末状态与「留给下一卷的钩子」；上一卷埋下没收回的伏笔，本卷要么 advance/payoff，要么在节拍里交代为什么先放着。",
    "17. 如果本书是换世界型（快穿/无限流），本卷开头必须先交代三件事：原主身份与处境、本轮任务与世界规则、上个世界带过来的遗留（资源/道具/因果/承诺）；不能直接从新世界的中段写起。",
    "",
    "【输出格式 · 九个键：goal/coreConflict/beats/climax/escalation/cast/foreshadowOps/endingState/detail】",
    `{"goal":"本卷目标","coreConflict":"核心冲突","beats":[{"title":"节拍名","summary":"发生什么、改变了什么","chapterHint":${vol.from_chapter}}],"climax":"卷末高潮与代价","escalation":"压力如何比上一卷上升","cast":["已登记人物"],"foreshadowOps":[{"key":"线索短语","action":"plant|advance|payoff"}],"endingState":"卷末主角处于什么状态","detail":{"stakes":"本卷失败会失去什么","subplotThreads":[{"name":"支线名","action":"plant|advance|payoff","note":"..."}],"relationshipChanges":[{"characters":["主角","师兄"],"change":"从...变成..."}],"powerChange":"本卷获得/失去的力量、身份、资源","newSettings":[{"name":"...","type":"地点|势力|物品|规则|人物","constraint":"..."}],"pacingPlan":"本卷节奏：前...中...后...","mustNotHappen":["本卷不能发生的事"],"handoffToNext":"下一卷必须接住的钩子","resourcePlan":{"numbers":[{"metric":"积分","start":1200,"end":3000,"income":[{"chapter":${vol.from_chapter},"amount":2000,"why":"完成首单"}],"spends":[{"chapter":${vol.from_chapter + 1},"amount":200,"why":"买情报"}]}],"items":[{"name":"关键物品","change":"gain|lose|use|destroy|repair|keep","chapter":${vol.from_chapter}}],"rank":{"start":"外门","end":"内门","breakthroughAt":${vol.from_chapter + 2}},"countdown":{"start":30,"end":25}}}}`,
    "beats 的每一项必须是对象，不能只写标题；至少 3 个。detail 与 detail.resourcePlan 都是必填对象，不能省略。",
    "",
    renderStageSkills("volume"),
    ...(craftText ? ["", craftText] : []),
  ].join("\n");

  // 把「伏笔计划」和「上一卷卷末状态」喂进提示词：
  // 不喂的话模型只能自己编 key，校验时对不上，写出来的数值也接不上。
  const fsPlan = db
    .prepare(
      `SELECT key, title, plant_chapter, due_chapter FROM foreshadow
       WHERE project_id = ? AND (due_chapter IS NULL OR due_chapter >= ?)
       ORDER BY plant_chapter LIMIT 40`,
    )
    .all(projectId, vol.from_chapter) as {
    key: string;
    title: string;
    plant_chapter: number;
    due_chapter: number | null;
  }[];
  // 已经出版正文的章节不再要求「本卷要埋」：它们已经写进正文了，重复要求会让模型写出矛盾的卷纲
  const writtenSet = writtenChaptersOf(projectId, db);
  const fsInRange = (c: number | null) =>
    c != null && c >= vol.from_chapter && c <= vol.to_chapter && !writtenSet.has(c);
  const foreshadowText = fsPlan.length
    ? [
        "【伏笔计划 · foreshadowOps.key 必须原样照抄这里的 key，不要改写措辞】",
        ...fsPlan.map((f) => {
          const mark = [fsInRange(f.plant_chapter) ? "本卷要埋" : "", fsInRange(f.due_chapter) ? "本卷到期" : ""]
            .filter(Boolean)
            .join("、");
          return `- ${f.key}：第 ${f.plant_chapter} 章埋${f.due_chapter != null ? ` → 第 ${f.due_chapter} 章收` : "（暂无回收章）"}${mark ? `（${mark}）` : ""}`;
        }),
      ].join("\n")
    : "【伏笔计划】全书还没有伏笔计划，本卷可以只写 advance，不要凭空 payoff。";

  // 章节级「本卷必须完成」清单：比在伏笔计划里标「本卷要埋」更好执行
  const mustLines = fsPlan.flatMap((f) => {
    const out: string[] = [];
    if (fsInRange(f.plant_chapter)) out.push(`- 第 ${f.plant_chapter} 章：plant「${f.key}」`);
    if (fsInRange(f.due_chapter)) out.push(`- 第 ${f.due_chapter} 章：payoff「${f.key}」`);
    return out;
  });
  const mustText = mustLines.length
    ? `【本卷必须完成 · 逐条落进 foreshadowOps，key 原样照抄】\n${mustLines.join("\n")}`
    : "";

  const prevContract =
    volumeIdx > 1 ? (getContract<VolumeContract>(projectId, "volume", volumeIdx - 1, db)?.value ?? null) : null;
  const prevEndText =
    volumeIdx > 1
      ? prevContract
        ? renderVolumeContractEnd(prevContract, volumeIdx - 1)
        : "【上一卷卷末状态】上一卷还没有卷末契约：本卷起点请与【全书设定契约】的初始值一致，并保证下一卷能接上。"
      : "";

  const bridgeText = renderVolumeBridge(projectId, volumeIdx, db);

  const volumeUser = (feedback: string) =>
    [
      `书名：${project.title}｜${project.channel} · ${project.genre}`,
      protagonistName ? `主角姓名（必须原样使用，不得改名）：${protagonistName}` : "",
      `本卷：第 ${volumeIdx}/${total} 卷《${vol.title}》（第 ${vol.from_chapter}–${vol.to_chapter} 章）`,
      `本卷一句话目标（骨架）：${vol.goal}`,
      prev ? `上一卷：第 ${prev.idx} 卷《${prev.title}》目标 ${prev.goal}` : "上一卷：无（本卷是开篇）",
      next ? `下一卷：第 ${next.idx} 卷《${next.title}》目标 ${next.goal}` : "下一卷：无（本卷是收尾）",
      "",
      "【全书大纲】",
      bookText,
      "",
      bookContractText,
      "",
      foreshadowText,
      "",
      mustText,
      "",
      prevEndText,
      "",
      bridgeText,
      "",
      contract,
      "",
      "【世界硬约束】",
      project.world_digest ?? "（无）",
      "",
      "【主线与卖点】",
      arcText || "（无）",
      "",
      "【已写正文契约 · 最高优先级，不得违背】",
      canonText || "（正文还没写，暂无约束）",
      "",
      `请输出第 ${volumeIdx} 卷《${vol.title}》的卷纲。`,
      feedback,
    ]
      .filter(Boolean)
      .join("\n");

  // 重新生成时，把「现有卷纲与总纲的偏差」一并交给模型：
  // 否则它从零开始写，上一版被打回的问题会原样再犯一次。
  const aligned = validateVolumeAgainstBook(projectId, volumeIdx, db);
  const priorIssues = formatPriorIssues(aligned.issues);
  const priorFeedback = priorIssues.length
    ? `\n【上一版卷纲与总纲的偏差 · 请逐条修掉，不要原样再来】\n${priorIssues.map((m) => `- ${m}`).join("\n")}`
    : "";

  const bookContract = getContract<BookContract>(projectId, "book", 0, db)?.value ?? null;
  const bookContractText = bookContract
    ? renderBookContract(bookContract).replace("生成时必须遵守", "本卷必须对齐")
    : "（全书没有设定契约；本卷请自行声明并保持自洽）";

  let value: z.infer<typeof volumeOutlineSchema> | null = null;
  let lastErr = "";
  let lastContractErrors: string[] = [];
  // 对齐问题（伏笔该埋没埋、支线漏写）多给一轮：它不影响契约合法性，但会影响后文可写性
  const MAX_ATTEMPTS = 4;
  let autoAddedOps = 0;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const r = await callJson({
      cfg,
      schema: volumeOutlineSchema,
      stage: `volume.outline.${volumeIdx}`,
      maxTokens: 8192,
      temperature: 0.8,
      repairs: attempt === 0 ? 2 : 1,
      signal,
      system: volumeSystem,
      user: volumeUser(
        [
          priorFeedback,
          lastErr ? `\n【上一版不合格原因 · 必须全部修掉】\n${lastErr}\n请重新输出完整 JSON。` : "",
        ]
          .filter(Boolean)
          .join(""),
      ),
      onUsage: (u) => logUsage(db, projectId, `volume.outline.${volumeIdx}`, u),
    });
    value = r.value;

    // 模型漏写的伏笔操作，直接补上（不靠再问一轮）：卷纲与伏笔计划必须始终对得上，
    // 否则后面写正文时这些线索就断了。已写正文的章节不计（那部分伏笔已经落地）。
    const required = requiredForeshadowOps(projectId, volumeIdx, db);
    if (required.length) {
      const ops = value.foreshadowOps ?? [];
      const missing = required.filter(
        (req) => !ops.some((o) => o.action === req.action && opMatchesKey(o.key, req.key)),
      );
      if (missing.length) {
        value.foreshadowOps = [
          ...ops,
          ...missing.slice(0, Math.max(0, 40 - ops.length)).map((m) => ({ key: m.key, action: m.action })),
        ];
        autoAddedOps += missing.length;
      }
    }

    // 这一版（还没落库）与总纲的对齐：伏笔该埋没埋、该收没收、支线/转折点漏写，
    // 都当成重排理由回喂，而不是写完再报一句「没有 plant」。
    const candAlign = validateVolumeCandidate(
      projectId,
      volumeIdx,
      {
        goal: value.goal,
        coreConflict: value.coreConflict,
        beats: value.beats,
        climax: value.climax,
        foreshadowOps: value.foreshadowOps ?? [],
        cast: value.cast,
        detail: value.detail,
      },
      db,
    );
    const planIssues = candAlign.issues.map((i) => i.message);

    const vIssues = validateVolumeOutline(value, {
      idx: vol.idx,
      fromChapter: vol.from_chapter,
      toChapter: vol.to_chapter,
    });
    const vErrors = vIssues.filter((i) => i.level === "error").map((e) => e.message);
    const cErrors = value.detail.resourcePlan
      ? validateVolumeContract(value.detail.resourcePlan, { idx: vol.idx, fromChapter: vol.from_chapter, toChapter: vol.to_chapter }, bookContract)
      : ["卷纲缺少 detail.resourcePlan（设定契约）"];
    if (vErrors.length === 0 && cErrors.length === 0 && planIssues.length === 0) {
      lastErr = "";
      break;
    }
    lastErr = [...vErrors, ...cErrors, ...planIssues].slice(0, 8).join("；");
    lastContractErrors = cErrors;
    if (attempt === MAX_ATTEMPTS - 1) {
      // 只有契约语义不通过（收支不平、阶位倒退）时不再整卷判死：
      // 卷纲正文仍可用，契约标 error 让作者在大纲页回改，避免卡住整本书。
      if (vErrors.length === 0) break;
      throw new Error(`第 ${volumeIdx} 卷卷纲不合格（已重试 2 次）：${lastErr}`);
    }
  }
  if (!value) throw new Error(`第 ${volumeIdx} 卷卷纲生成失败`);

  const issues = validateVolumeOutline(value, {
    idx: vol.idx,
    fromChapter: vol.from_chapter,
    toChapter: vol.to_chapter,
  });
  const errors = issues.filter((i) => i.level === "error");
  if (errors.length > 0) {
    throw new Error(`第 ${volumeIdx} 卷卷纲不合格：${errors.map((e) => e.message).join("；")}`);
  }

  const t = now();
  tx(db, () => {
    db.prepare(
      `INSERT INTO volume_outline
        (project_id, volume_idx, goal, core_conflict, beats_json, climax, escalation,
         cast_json, foreshadow_ops_json, ending_state, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)
       ON CONFLICT(project_id, volume_idx) DO UPDATE SET
         goal = excluded.goal, core_conflict = excluded.core_conflict, beats_json = excluded.beats_json,
         climax = excluded.climax, escalation = excluded.escalation, cast_json = excluded.cast_json,
         foreshadow_ops_json = excluded.foreshadow_ops_json, ending_state = excluded.ending_state,
         status = 'draft', updated_at = excluded.updated_at`,
    ).run(
      projectId,
      volumeIdx,
      value.goal,
      value.coreConflict,
      JSON.stringify(value.beats),
      value.climax,
      value.escalation,
      JSON.stringify(value.cast),
      JSON.stringify(value.foreshadowOps ?? []),
      value.endingState,
      t,
      t,
    );

    db.prepare(
      `INSERT INTO volume_outline_detail (project_id, volume_idx, detail_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, volume_idx) DO UPDATE SET detail_json = excluded.detail_json, updated_at = excluded.updated_at`,
    ).run(projectId, volumeIdx, JSON.stringify(value.detail), t, t);

    if (value.detail.resourcePlan) {
      persistContract(projectId, "volume", volumeIdx, value.detail.resourcePlan, lastContractErrors, db);
    }

    // 同步回旧字段，保证章纲/导出等已有消费方不用等改版
    db.prepare(
      `UPDATE outline_volume SET conflict_escalation = ?, climax_json = ?, arc_json = ?, beats_json = ?, updated_at = ?
        WHERE project_id = ? AND idx = ?`,
    ).run(
      value.escalation,
      JSON.stringify({ climax: value.climax }),
      JSON.stringify({
        coreConflict: value.coreConflict,
        cast: value.cast,
        endingState: value.endingState,
        foreshadowOps: value.foreshadowOps ?? [],
      }),
      JSON.stringify(value.beats),
      t,
      projectId,
      volumeIdx,
    );

    db.prepare(
      `INSERT INTO project_stage_state (project_id, stage, scope_key, status, confirmed_at, last_run_at, updated_at)
       VALUES (?, 'volume', ?, 'done', ?, ?, ?)
       ON CONFLICT(project_id, stage, scope_key) DO UPDATE SET status='done', confirmed_at=excluded.confirmed_at, last_run_at=excluded.last_run_at, updated_at=excluded.updated_at`,
    ).run(projectId, String(volumeIdx), t, t, t);
  });

  recordWatchHashes(projectId, "volume", db);

  const state = getOutline(projectId, db);
  if (autoAddedOps > 0) {
    issues.push({
      level: "warn",
      volumeIdx,
      message: `模型漏写了 ${autoAddedOps} 条伏笔操作，已按伏笔计划自动补上（plant/payoff 都在本卷范围内）`,
    });
  }

  return {
    state,
    detail: state.volumeOutlines.find((v) => v.volumeIdx === volumeIdx) ?? null,
    issues,
    priorIssues,
    autoAddedOps,
  };
}
