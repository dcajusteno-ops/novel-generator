import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { bridgeIssues } from "./bridge.ts";

/**
 * 卷纲 ↔ 全书大纲 的对齐检查。
 *
 * 已有校验只覆盖「结构 + 数值契约」（validateBookOutline / validateVolumeOutline /
 * validateVolumeContract），叙述层面的约定没人核对：总纲写了某卷要推进哪条支线、
 * 要发生哪个转折点、哪条伏笔到期回收，卷纲有没有真的接住。这里补的正是这一层。
 *
 * 全部是 warn，不阻断流程——作者可以有意偏离，只要知道自己在偏离。
 */

export interface AlignIssue {
  level: "error" | "warn";
  code:
    | "no-volume"
    | "no-outline"
    | "turning-point"
    | "subplot"
    | "foreshadow"
    | "metric-continuity"
    | "bridge";
  message: string;
}

export interface VolumeAlignment {
  volumeIdx: number;
  ok: boolean;
  checked: number;
  issues: AlignIssue[];
}

export interface ProjectAlignment {
  volumes: VolumeAlignment[];
  summary: { volumes: number; warn: number; error: number };
}

type BookDetail = {
  subplots?: { name: string; setup?: string; payoff?: string; volumes?: number[] }[];
  turningPoints?: { volumeIdx: number; event: string; impact: string }[];
};

type VolumeDetail = {
  subplotThreads?: { name: string; action?: string; note?: string }[];
  resourcePlan?: { numbers?: { metric: string; start: number; end: number }[] };
};

type Beats = { title: string; summary: string }[];
type ForeshadowOp = { key: string; action: "plant" | "advance" | "payoff" };

const norm = (s: string) => s.replace(/[\s，。、；：！？“”"'（）【】《》…—\-·,.;:!?"'()\[\]{}]/gu, "");

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function bigrams(s: string): string[] {
  const t = norm(s);
  if (t.length < 2) return t ? [t] : [];
  const out: string[] = [];
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
  return out;
}

/** 两段中文的重合度：以左侧的二元组为准，落在右侧的比例。 */
function overlapRatio(left: string, right: string): number {
  const a = bigrams(left);
  if (!a.length) return 1;
  const b = norm(right);
  let hit = 0;
  for (const g of a) if (b.includes(g)) hit++;
  return hit / a.length;
}

function sameName(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

/** 这些二元组几乎出现在任何章纲里，拿来判断「对得上节拍」只会互相干扰 */
const GENERIC_BIGRAMS = new Set([
  "主角", "众人", "他们", "她们", "自己", "事情", "开始", "已经", "然后", "这个",
  "那个", "一个", "什么", "我们", "你们", "此时", "这时", "当下", "之后", "之前",
]);

/** 左侧与右侧共有的、剔除通用词之后的二元组 */
function matchedBigrams(left: string, right: string): string[] {
  const pool = new Set(bigrams(right));
  return bigrams(left).filter((b) => !GENERIC_BIGRAMS.has(b) && pool.has(b));
}

function clip(s: string, max = 26): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function readVolumeRows(projectId: string, db: Db) {
  return db
    .prepare(
      `SELECT idx, title, from_chapter, to_chapter, goal FROM outline_volume WHERE project_id = ? ORDER BY idx`,
    )
    .all(projectId) as { idx: number; title: string; from_chapter: number; to_chapter: number; goal: string }[];
}

function readVolumeContract(projectId: string, volumeIdx: number, db: Db) {
  const row = db
    .prepare(`SELECT contract_json, status FROM outline_contract WHERE project_id = ? AND scope = 'volume' AND ref_idx = ?`)
    .get(projectId, volumeIdx) as { contract_json: string; status: string } | undefined;
  if (!row) return null;
  return parseJson<{ numbers?: { metric: string; start: number; end: number }[] }>(row.contract_json, {});
}

/** 卷纲候选（生成中、还没落库的那一版）；不给就用库里现有的 */
export interface VolumeCandidate {
  goal: string;
  coreConflict: string;
  beats: { title: string; summary: string }[];
  climax: string;
  foreshadowOps?: ForeshadowOp[];
  cast?: string[];
  detail: VolumeDetail;
}

export function validateVolumeAgainstBook(
  projectId: string,
  volumeIdx: number,
  db: Db = ensureMigrated(),
): VolumeAlignment {
  return checkVolume(projectId, volumeIdx, db, null);
}

/** 生成过程中校验「模型刚写出来的这一版」，用于把偏差直接回喂让它重写 */
export function validateVolumeCandidate(
  projectId: string,
  volumeIdx: number,
  candidate: VolumeCandidate,
  db: Db = ensureMigrated(),
): VolumeAlignment {
  return checkVolume(projectId, volumeIdx, db, candidate);
}

/** 已经写出正文的章节号：这些章里的伏笔已经落在正文里，不该再要求新版卷纲去「埋」。 */
export function writtenChaptersOf(projectId: string, db: Db): Set<number> {
  const rows = db
    .prepare(`SELECT chapter_idx FROM chapter WHERE project_id = ? AND word_count > 0`)
    .all(projectId) as { chapter_idx: number }[];
  return new Set(rows.map((r) => r.chapter_idx));
}

/** 伏笔操作与计划 key 是否算对得上（宽容匹配，模型常改一两个字或换个标点）。 */
export function opMatchesKey(opKey: string, plannedKey: string): boolean {
  return (
    sameName(opKey, plannedKey) ||
    overlapRatio(plannedKey, opKey) >= 0.5 ||
    overlapRatio(opKey, plannedKey) >= 0.5
  );
}

export interface RequiredForeshadowOp {
  key: string;
  title: string;
  action: "plant" | "payoff";
  chapter: number;
}

/**
 * 本卷按伏笔计划必须出现的 plant / payoff（排除已经写出正文的章节）。
 * 用来做「生成后兜底补写」：模型漏掉时不再只报 warning，而是程序化补一条，
 * 保证卷纲和伏笔计划始终对得上。
 */
export function requiredForeshadowOps(projectId: string, volumeIdx: number, db: Db): RequiredForeshadowOp[] {
  const vol = readVolumeRows(projectId, db).find((r) => r.idx === volumeIdx);
  if (!vol) return [];
  const written = writtenChaptersOf(projectId, db);
  const rows = db
    .prepare(
      `SELECT key, title, plant_chapter, due_chapter FROM foreshadow
       WHERE project_id = ? AND (plant_chapter BETWEEN ? AND ? OR due_chapter BETWEEN ? AND ?)`,
    )
    .all(projectId, vol.from_chapter, vol.to_chapter, vol.from_chapter, vol.to_chapter) as {
    key: string;
    title: string;
    plant_chapter: number;
    due_chapter: number | null;
  }[];
  const out: RequiredForeshadowOp[] = [];
  for (const f of rows) {
    const within = (c: number | null) => c != null && c >= vol.from_chapter && c <= vol.to_chapter && !written.has(c);
    if (within(f.plant_chapter)) out.push({ key: f.key, title: f.title || f.key, action: "plant", chapter: f.plant_chapter });
    if (within(f.due_chapter)) out.push({ key: f.key, title: f.title || f.key, action: "payoff", chapter: f.due_chapter! });
  }
  return out;
}

function checkVolume(
  projectId: string,
  volumeIdx: number,
  db: Db,
  candidate: VolumeCandidate | null,
): VolumeAlignment {
  const issues: AlignIssue[] = [];
  let checked = 0;

  const rows = readVolumeRows(projectId, db);
  const vol = rows.find((r) => r.idx === volumeIdx);
  if (!vol) {
    return {
      volumeIdx,
      ok: false,
      checked: 0,
      issues: [{ level: "error", code: "no-volume", message: `全书大纲里没有第 ${volumeIdx} 卷` }],
    };
  }

  const bookRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as { detail_json: string } | undefined;
  const bookDetail = bookRow ? parseJson<BookDetail>(bookRow.detail_json, {}) : {};

  const outlineRow = db
    .prepare(
      `SELECT goal, core_conflict, beats_json, climax, foreshadow_ops_json, cast_json FROM volume_outline
       WHERE project_id = ? AND volume_idx = ?`,
    )
    .get(projectId, volumeIdx) as
    | {
        goal: string;
        core_conflict: string;
        beats_json: string;
        climax: string;
        foreshadow_ops_json: string;
        cast_json: string | null;
      }
    | undefined;

  const detailRow = db
    .prepare(`SELECT detail_json FROM volume_outline_detail WHERE project_id = ? AND volume_idx = ?`)
    .get(projectId, volumeIdx) as { detail_json: string } | undefined;
  const volumeDetail = detailRow ? parseJson<VolumeDetail>(detailRow.detail_json, {}) : {};

  // 还没写卷纲：不判对错，只提示（生成中的候选版不走这条）
  if (!outlineRow && !candidate) {
    return {
      volumeIdx,
      ok: true,
      checked: 0,
      // 卷纲还没生成不算「偏差」，单独标记，避免把待办混进偏差统计
      issues: [{ level: "warn", code: "no-outline", message: `第 ${volumeIdx} 卷还没有卷纲，无法与总纲对齐` }],
    };
  }

  const beats = candidate ? candidate.beats : parseJson<Beats>(outlineRow!.beats_json, []);
  const ops = candidate ? (candidate.foreshadowOps ?? []) : parseJson<ForeshadowOp[]>(outlineRow!.foreshadow_ops_json, []);
  const volumeText = [
    candidate ? candidate.goal : outlineRow!.goal,
    candidate ? candidate.coreConflict : outlineRow!.core_conflict,
    candidate ? candidate.climax : outlineRow!.climax,
    vol.title,
    ...beats.map((b) => `${b.title} ${b.summary}`),
  ].join(" ");

  // 1. 总纲点名本卷的转折点，卷纲要有对应节拍
  const tps = (bookDetail.turningPoints ?? []).filter((t) => t.volumeIdx === volumeIdx);
  for (const tp of tps) {
    checked++;
    if (overlapRatio(`${tp.event} ${tp.impact}`, volumeText) < 0.2) {
      issues.push({
        level: "warn",
        code: "turning-point",
        message: `总纲第 ${volumeIdx} 卷的转折点「${clip(tp.event)}」在卷纲节拍里找不到对应内容`,
      });
    }
  }

  // 2. 总纲标了在哪些卷推进的支线，本卷要写进 subplotThreads
  const threads = (candidate ? candidate.detail.subplotThreads : volumeDetail.subplotThreads) ?? [];
  for (const s of bookDetail.subplots ?? []) {
    if (!Array.isArray(s.volumes) || !s.volumes.includes(volumeIdx)) continue;
    checked++;
    if (!threads.some((t) => sameName(t.name, s.name))) {
      issues.push({
        level: "warn",
        code: "subplot",
        message: `总纲把支线「${clip(s.name, 18)}」标在第 ${volumeIdx} 卷推进，但本卷支线里没写它`,
      });
    }
  }

  // 3. 伏笔：本卷该埋的要有 plant，本卷到期的要有 payoff
  const fsRows = db
    .prepare(
      `SELECT key, title, plant_chapter, due_chapter FROM foreshadow
       WHERE project_id = ? AND (plant_chapter BETWEEN ? AND ? OR due_chapter BETWEEN ? AND ?)`,
    )
    .all(projectId, vol.from_chapter, vol.to_chapter, vol.from_chapter, vol.to_chapter) as {
    key: string;
    title: string;
    plant_chapter: number;
    due_chapter: number | null;
  }[];
  // 已经出版正文的章节里，伏笔已经落地了：不再要求新版卷纲重复 plant / payoff
  const written = writtenChaptersOf(projectId, db);
  for (const f of fsRows) {
    const has = (action: ForeshadowOp["action"]) => ops.some((o) => o.action === action && opMatchesKey(o.key, f.key));
    const label = `「${clip(f.title || f.key, 18)}」`;
    if (
      f.plant_chapter >= vol.from_chapter &&
      f.plant_chapter <= vol.to_chapter &&
      !written.has(f.plant_chapter)
    ) {
      checked++;
      if (!has("plant")) {
        issues.push({
          level: "warn",
          code: "foreshadow",
          message: `伏笔${label}按总纲应在第 ${f.plant_chapter} 章埋下，本卷的伏笔操作里没有 plant`,
        });
      }
    }
    if (
      f.due_chapter != null &&
      f.due_chapter >= vol.from_chapter &&
      f.due_chapter <= vol.to_chapter &&
      !written.has(f.due_chapter)
    ) {
      checked++;
      if (!has("payoff")) {
        issues.push({
          level: "warn",
          code: "foreshadow",
          message: `伏笔${label}按总纲在第 ${f.due_chapter} 章到期，本卷的伏笔操作里没有 payoff`,
        });
      }
    }
  }

  // 4. 数值跨卷接续：上一卷卷末 = 本卷卷初
  if (volumeIdx > 1) {
    const prev = readVolumeContract(projectId, volumeIdx - 1, db);
    const cur =
      (candidate ? candidate.detail.resourcePlan?.numbers : volumeDetail.resourcePlan?.numbers) ??
      readVolumeContract(projectId, volumeIdx, db)?.numbers ??
      [];
    if (prev?.numbers?.length && cur.length) {
      for (const n of cur) {
        const p = prev.numbers!.find((x) => sameName(x.metric, n.metric));
        if (!p) continue;
        checked++;
        if (Math.abs(p.end - n.start) > 0.001) {
          issues.push({
            level: "warn",
            code: "metric-continuity",
            message: `${n.metric}：第 ${volumeIdx - 1} 卷卷末 ${p.end}，第 ${volumeIdx} 卷卷初 ${n.start}，中间对不上`,
          });
        }
      }
    }
  }

  // 5. 卷与卷的叙事衔接：上一卷怎么收的、留的钩子、未收伏笔、在场人物
  const bridge = bridgeIssues(projectId, volumeIdx, db, {
    text: volumeText,
    opening: candidate
      ? [candidate.goal, ...candidate.beats.slice(0, 2).map((b) => `${b.title} ${b.summary}`)].join(" ")
      : [outlineRow!.goal, ...beats.slice(0, 2).map((b) => `${b.title} ${b.summary}`)].join(" "),
    ops,
    cast: candidate?.cast ?? parseJson<string[]>(outlineRow!.cast_json ?? "[]", []),
  });
  issues.push(...bridge.issues);
  checked += bridge.checked;

  return {
    volumeIdx,
    ok: issues.every((i) => i.level !== "error"),
    checked,
    issues,
  };
}

export function alignmentForProject(projectId: string, db: Db = ensureMigrated()): ProjectAlignment {
  const rows = db
    .prepare(`SELECT idx FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as { idx: number }[];
  const volumes = rows.map((r) => validateVolumeAgainstBook(projectId, r.idx, db));
  // 「还没有卷纲」是待办不是偏差，不计入 warn/error
  const real = (v: VolumeAlignment) => v.issues.filter((i) => i.code !== "no-outline");
  const warn = volumes.filter((v) => real(v).some((i) => i.level === "warn")).length;
  const error = volumes.filter((v) => real(v).some((i) => i.level === "error")).length;
  return { volumes, summary: { volumes: volumes.length, warn, error } };
}

// ---------------------------------------------------------------- 章纲

export interface ChapterAlignIssue extends AlignIssue {
  chapterIdx: number;
}

export interface ChapterAlignItem {
  chapterIdx: number;
  goal: string;
  conflict: string;
  scenes: string[];
  foreshadowOps?: { key: string; action: string }[];
}

export interface BeatRange {
  from: number;
  to: number;
  text: string;
}

/**
 * 章纲 ↔ 伏笔计划 / 卷关键节拍 的对齐检查。
 *
 * 卷纲那层的检查只到「本卷有没有 plant/payoff」，章纲这层要具体到章：
 * 计划说第 15 章埋某条伏笔，第 15 章章纲里就必须有这条 plant，否则写正文时
 * 根本不会埋，等到期了才发现「这伏笔哪来的」。节拍覆盖则用来发现凑章数。
 */
export function chapterAlignmentIssues(items: ChapterAlignItem[], ctx: { foreshadows: ForeshadowRow[]; beats: BeatRange[] }): ChapterAlignIssue[] {
  const out: ChapterAlignIssue[] = [];
  const opMatches = (ops: { key: string; action: string }[], expected: string, action: string) =>
    ops.some((o) => o.action === action && (sameName(o.key, expected) || overlapRatio(expected, o.key) >= 0.5 || overlapRatio(o.key, expected) >= 0.5));

  for (const c of items) {
    const ops = c.foreshadowOps ?? [];

    // 1. 计划在这一章埋 / 收的伏笔，本章章纲必须有对应操作
    for (const f of ctx.foreshadows) {
      if (f.plant_chapter === c.chapterIdx && !opMatches(ops, f.key, "plant")) {
        out.push({
          level: "error",
          chapterIdx: c.chapterIdx,
          code: "foreshadow",
          message: `伏笔「${clip(f.key, 18)}」按计划应在第 ${c.chapterIdx} 章埋下，本章 foreshadowOps 里没有 plant`,
        });
      }
      if (f.due_chapter === c.chapterIdx && !opMatches(ops, f.key, "payoff")) {
        out.push({
          level: "error",
          chapterIdx: c.chapterIdx,
          code: "foreshadow",
          message: `伏笔「${clip(f.key, 18)}」按计划应在第 ${c.chapterIdx} 章回收，本章 foreshadowOps 里没有 payoff`,
        });
      }
    }

    // 2. 这一章得落在本卷的关键节拍上，别写成凑章数的日常
    const beat = ctx.beats.find((b) => c.chapterIdx >= b.from && c.chapterIdx <= b.to);
    if (beat && beat.text.trim()) {
      // 只共享「主角」这种泛词不算接上节拍，至少要有两个实词二元组重合
      if (matchedBigrams(`${c.goal} ${c.conflict}`, beat.text).length < 2) {
        out.push({
          level: "warn",
          chapterIdx: c.chapterIdx,
          code: "turning-point",
          message: `第 ${c.chapterIdx} 章的目标「${clip(c.goal, 16)}」跟本卷关键节拍对不上，可能是凑章数`,
        });
      }
    }
  }
  return out;
}

export type ForeshadowRow = { key: string; title?: string; plant_chapter: number; due_chapter: number | null };

export interface ChaptersAlignment {
  chapters: { chapterIdx: number; ok: boolean; issues: ChapterAlignIssue[] }[];
  summary: { chapters: number; warn: number; error: number };
}

/**
 * 已落库章纲的批量对齐检查（开篇方案写的前 3 章也在内）。
 * 生成时会实时校验，但作者手改、或旧版本生成的章纲不会重新跑，
 * 所以章纲页需要这份「有问题的章」清单。
 */
export function chaptersAlignmentForProject(projectId: string, db: Db = ensureMigrated()): ChaptersAlignment {
  const rows = db
    .prepare(
      `SELECT chapter_idx, goal, conflict, scenes_json, foreshadow_ops_json FROM outline_chapter
        WHERE project_id = ? ORDER BY chapter_idx`,
    )
    .all(projectId) as {
    chapter_idx: number;
    goal: string;
    conflict: string;
    scenes_json: string;
    foreshadow_ops_json: string | null;
  }[];
  if (rows.length === 0) return { chapters: [], summary: { chapters: 0, warn: 0, error: 0 } };

  const foreshadows = db
    .prepare(`SELECT key, plant_chapter, due_chapter FROM foreshadow WHERE project_id = ?`)
    .all(projectId) as ForeshadowRow[];

  const beatRanges: BeatRange[] = (
    db
      .prepare(
        `SELECT v.from_chapter AS f, v.to_chapter AS t, o.beats_json AS beats
           FROM outline_volume v
           LEFT JOIN volume_outline o ON o.project_id = v.project_id AND o.volume_idx = v.idx
          WHERE v.project_id = ?`,
      )
      .all(projectId) as { f: number; t: number; beats: string | null }[]
  )
    .map((r) => {
      let text = "";
      try {
        const beats = JSON.parse(r.beats ?? "[]") as { title?: string; summary?: string }[];
        text = beats.map((b) => `${b.title ?? ""} ${b.summary ?? ""}`).join("｜");
      } catch {
        text = "";
      }
      return { from: r.f, to: r.t, text };
    })
    .filter((b) => b.text.trim().length > 0);

  const items: ChapterAlignItem[] = rows.map((r) => ({
    chapterIdx: r.chapter_idx,
    goal: r.goal,
    conflict: r.conflict,
    scenes: parseJson<string[]>(r.scenes_json, []),
    foreshadowOps: parseJson<{ key: string; action: string }[]>(r.foreshadow_ops_json, []),
  }));
  const all = chapterAlignmentIssues(items, { foreshadows, beats: beatRanges });
  const chapters = items.map((c) => {
    const issues = all.filter((i) => i.chapterIdx === c.chapterIdx);
    return { chapterIdx: c.chapterIdx, ok: issues.every((i) => i.level !== "error"), issues };
  });
  const warn = chapters.filter((c) => c.issues.some((i) => i.level === "warn")).length;
  const error = chapters.filter((c) => !c.ok).length;
  return { chapters, summary: { chapters: chapters.length, warn, error } };
}
