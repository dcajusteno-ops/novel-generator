import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { parseNovelTxt, sampleDigest, type ParsedSample, type SampleArc } from "./parse.ts";
import {
  fallbackProfile,
  renderStyleProfile,
  styleProfileSchema,
  titleRuleText,
  type StyleProfile,
} from "./profile.ts";

/**
 * 样板书库：导入 → 解析 → 提炼画像 → 绑定到作品。
 *
 * 原文副本落在 data/samples/<id>.txt，只在提炼时读，不进生成链路；
 * 生成链路读的是 style_sample.profile_json 里的结构化画像。
 */

export interface StyleSampleRow {
  id: string;
  title: string;
  author: string | null;
  genre: string | null;
  intro: string | null;
  source_path: string | null;
  chapter_count: number;
  char_count: number;
  arc_count: number;
  arcs_json: string | null;
  titles_json: string | null;
  profile_json: string | null;
  profile_model: string | null;
  profile_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StyleSampleView {
  id: string;
  title: string;
  author: string | null;
  genre: string | null;
  intro: string | null;
  chapterCount: number;
  charCount: number;
  arcs: SampleArc[];
  titles: string[];
  profile: StyleProfile | null;
  profileModel: string | null;
  profileAt: number | null;
  createdAt: number;
}

const SAMPLE_DIR = resolve(process.cwd(), "data", "samples");

function toView(row: StyleSampleRow): StyleSampleView {
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    genre: row.genre,
    intro: row.intro,
    chapterCount: row.chapter_count,
    charCount: row.char_count,
    arcs: row.arcs_json ? (JSON.parse(row.arcs_json) as SampleArc[]) : [],
    titles: row.titles_json ? (JSON.parse(row.titles_json) as string[]) : [],
    profile: row.profile_json ? (JSON.parse(row.profile_json) as StyleProfile) : null,
    profileModel: row.profile_model,
    profileAt: row.profile_at,
    createdAt: row.created_at,
  };
}

function insertParsed(parsed: ParsedSample, opts: { genre?: string | null; sourcePath?: string | null; text?: string }, db: Db): StyleSampleRow {
  const id = ulid();
  const t = now();
  db.prepare(
    `INSERT INTO style_sample
      (id, title, author, genre, intro, source_path, chapter_count, char_count, arc_count,
       arcs_json, titles_json, profile_json, profile_model, profile_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
  ).run(
    id,
    parsed.title,
    parsed.author,
    opts.genre ?? null,
    parsed.intro,
    opts.sourcePath ?? null,
    parsed.chapterCount,
    parsed.charCount,
    parsed.arcs.length,
    JSON.stringify(parsed.arcs),
    JSON.stringify(parsed.titles),
    t,
    t,
  );
  // 只为本机文件导入留一份原文副本（粘贴文本不落盘，省空间也避免误存）
  if (opts.text && opts.sourcePath) {
    mkdirSync(SAMPLE_DIR, { recursive: true });
    writeFileSync(join(SAMPLE_DIR, `${id}.txt`), opts.text, "utf8");
  }
  return getSampleRow(id, db)!;
}

export function getSampleRow(id: string, db: Db = ensureMigrated()): StyleSampleRow | null {
  const row = db.prepare(`SELECT * FROM style_sample WHERE id = ?`).get(id) as unknown as
    | StyleSampleRow
    | undefined;
  return row ?? null;
}

export function listSamples(db: Db = ensureMigrated()): StyleSampleView[] {
  const rows = db.prepare(`SELECT * FROM style_sample ORDER BY updated_at DESC`).all() as unknown as StyleSampleRow[];
  return rows.map(toView);
}

export function getSample(id: string, db: Db = ensureMigrated()): StyleSampleView | null {
  const row = getSampleRow(id, db);
  return row ? toView(row) : null;
}

/** 从本机路径导入一本样书（txt，UTF-8） */
export function importSampleFromFile(filePath: string, opts: { genre?: string } = {}, db: Db = ensureMigrated()): StyleSampleView {
  const text = readFileSync(resolve(filePath), "utf8");
  return importSampleFromText(text, { ...opts, sourcePath: resolve(filePath) }, db);
}

/** 从文本导入一本样书 */
export function importSampleFromText(
  text: string,
  opts: { genre?: string | null; sourcePath?: string | null } = {},
  db: Db = ensureMigrated(),
): StyleSampleView {
  const parsed = parseNovelTxt(text);
  if (parsed.chapterCount < 3) {
    throw new Error("这个文件没有解析出章节：需要「第1章 标题」这种行首章节标题的纯文本（txt）。");
  }
  const row = insertParsed(parsed, { ...opts, text }, db);
  return toView(row);
}

export function deleteSample(id: string, db: Db = ensureMigrated()): void {
  db.prepare(`DELETE FROM style_sample WHERE id = ?`).run(id);
  // 绑定这本书的作品同时解绑
  db.prepare(`UPDATE project SET style_sample_id = NULL, updated_at = ? WHERE style_sample_id = ?`).run(now(), id);
  // 原文副本顺手删掉（真有 4MB，留着只是占盘）
  try {
    unlinkSync(join(SAMPLE_DIR, `${id}.txt`));
  } catch {
    /* 没有副本文件就算了 */
  }
}

/** 提炼画像（一次结构化 LLM 调用）。失败抛错，调用方决定是否用兜底画像。 */
export async function analyzeSample(
  id: string,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal } = {},
): Promise<StyleSampleView> {
  const row = getSampleRow(id, db);
  if (!row) throw new Error("样书不存在");
  const cfg = requireLlm();
  const file = join(SAMPLE_DIR, `${id}.txt`);
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    text = null;
  }
  const parsed: ParsedSample = {
    title: row.title,
    author: row.author,
    intro: row.intro,
    chapterCount: row.chapter_count,
    charCount: row.char_count,
    arcs: row.arcs_json ? (JSON.parse(row.arcs_json) as SampleArc[]) : [],
    chapterTitles: [],
    titles: row.titles_json ? (JSON.parse(row.titles_json) as string[]) : [],
  };
  const digest = sampleDigest(parsed);
  // 有原文时补两段开头正文做「开篇法」样本（每段 500 字，只用于看起手式）
  let openingExcerpt = "";
  if (text) {
    const body = text.slice(0, 6000);
    const firstChapter = body.slice(Math.max(0, body.search(/第\s*[0-9零〇一二三四五六七八九十百千两]+\s*章/u)));
    openingExcerpt = firstChapter.slice(0, 900);
  }

  const { value } = await callJson({
    cfg,
    schema: styleProfileSchema,
    stage: "sample.analyze",
    maxTokens: 1200,
    temperature: 0.3,
    timeoutMs: 180_000,
    signal: opts.signal,
    system: [
      "你是网文编辑，负责从一本「读者认可的样书」里提炼可复用的写法画像，供 AI 写同类新书时参考。",
      "只提炼「法」：切入角度、视角、语言、开篇法、节奏、副本结构、章节标题命名法、常用爽点、禁止事项。",
      "不要复述剧情细节，不要抄原文句子；画像要能让另一本书「照着这个角度和手感」写，而不是「复刻这本书」。",
      "只输出 JSON。",
      "",
      "字段说明：",
      "- angle：从谁的视角、站在谁的立场、怎么写这个题材（≤60 字）",
      "- hook：一句话卖点",
      "- pov / tone / opening：视角、语言风格、第一章怎么起手",
      "- pacing：每章字数、单个副本章数区间、几章一个爽点（从样本统计，不要瞎编）",
      "- arcTitleStyle：副本/卷的命名法（快穿题材重点：类型标签+身份反差）",
      "- chapterTitleRules：2–5 条标题写法（要通俗，≤50 字一条）",
      "- titleExamples：从样书标题里挑 6–12 条最能体现「通俗易懂」的",
      "- tropes / taboos：常用爽点与禁止事项",
    ].join("\n"),
    user: `${digest}\n\n${openingExcerpt ? `【开篇样本 · 只看起手式】\n${openingExcerpt.slice(0, 700)}` : ""}`,
  });

  db.prepare(
    `UPDATE style_sample SET profile_json = ?, profile_model = ?, profile_at = ?, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(value), cfg.model, now(), now(), id);
  return toView(getSampleRow(id, db)!);
}

/** 画像；没有就让调用方用兜底画像 */
export function sampleProfile(id: string, db: Db = ensureMigrated()): StyleProfile | null {
  const row = getSampleRow(id, db);
  if (!row?.profile_json) return null;
  try {
    return styleProfileSchema.parse(JSON.parse(row.profile_json));
  } catch {
    return null;
  }
}

/** 项目绑定的样本与画像（画像缺失时用兜底画像，保证注入永远有东西可用） */
export function projectStyleSample(
  projectId: string,
  db: Db = ensureMigrated(),
): { sample: StyleSampleRow; profile: StyleProfile } | null {
  const project = db.prepare(`SELECT style_sample_id FROM project WHERE id = ?`).get(projectId) as unknown as
    | { style_sample_id: string | null }
    | undefined;
  const sampleId = project?.style_sample_id;
  if (!sampleId) return null;
  const sample = getSampleRow(sampleId, db);
  if (!sample) return null;
  const profile = sampleProfile(sampleId, db) ?? fallbackProfile(rowToParsed(sample));
  return { sample, profile };
}

function rowToParsed(row: StyleSampleRow): ParsedSample {
  return {
    title: row.title,
    author: row.author,
    intro: row.intro,
    chapterCount: row.chapter_count,
    charCount: row.char_count,
    arcs: row.arcs_json ? (JSON.parse(row.arcs_json) as SampleArc[]) : [],
    chapterTitles: [],
    titles: row.titles_json ? (JSON.parse(row.titles_json) as string[]) : [],
  };
}

/** 写提示词用的画像段；没绑样书返回空串（生成链路据此跳过注入） */
export function styleBlockForProject(projectId: string, db: Db = ensureMigrated()): string {
  const found = projectStyleSample(projectId, db);
  if (!found) return "";
  return renderStyleProfile(found.profile, found.sample.title);
}

/** 章纲提示词里的标题命名规则；没绑样书返回通用规则 */
export function titleRulesForProject(projectId: string, db: Db = ensureMigrated()): string {
  const found = projectStyleSample(projectId, db);
  if (!found) {
    return [
      "章节标题必须通俗易懂：6–14 字，短句或对话，不用书名号、不在结尾加标点；",
      "要能一眼看出这章发生了什么事，不要写成一句没头没尾的剧情概述。",
    ].join("\n");
  }
  return titleRuleText(found.profile);
}

/** 绑定/解绑（sampleId 传 null 解绑） */
export function bindSampleToProject(projectId: string, sampleId: string | null, db: Db = ensureMigrated()): void {
  if (sampleId && !getSampleRow(sampleId, db)) throw new Error("样书不存在");
  db.prepare(`UPDATE project SET style_sample_id = ?, updated_at = ? WHERE id = ?`).run(sampleId, now(), projectId);
}

export function sampleDir(): string {
  return SAMPLE_DIR;
}

export function ensureSampleDir(): string {
  mkdirSync(dirname(join(SAMPLE_DIR, "x.txt")), { recursive: true });
  return SAMPLE_DIR;
}
