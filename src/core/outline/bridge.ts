import type { Db } from "../db/driver.ts";

/**
 * 卷与卷之间的「叙事衔接」：上一卷怎么收的、留下什么钩子、埋了哪些还没收的伏笔、
 * 哪些人物要跟着走——这一卷开头有没有接住。
 *
 * 结构校验（卷区间、数值契约）管不到这一层：数值可以完美接上，读起来还是像两本书。
 * 快穿/无限流这类「一卷一个世界」的题材最吃这个，所以单独识别出「换世界模式」，
 * 要求本卷开头交代原主身份、系统任务与上个世界的遗留。
 */

export interface BridgeIssue {
  level: "warn";
  code: "bridge";
  message: string;
}

type Beat = { title: string; summary: string };
type Op = { key: string; action: string };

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

/** 左侧的二元组有多少比例落在右侧 */
function overlapRatio(left: string, right: string): number {
  const a = bigrams(left);
  if (!a.length) return 1;
  const b = norm(right);
  let hit = 0;
  for (const g of a) if (b.includes(g)) hit++;
  return hit / a.length;
}

function clip(s: string, max = 26): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 换世界型题材：每卷（或每几卷）换一个世界，最需要显式过渡 */
const WORLD_SWITCH_RE = /快穿|综穿|穿书|无限流|诸天|万界|末世|轮回|副本/;
/** 换世界时开头必须交代的东西，命中一半以上才算交代了 */
const WORLD_SWITCH_KEYS = ["原主", "身份", "任务", "世界", "系统", "积分", "位面", "宿主", "遗留"];

export function isWorldSwitchStory(genre: string, subGenre?: string | null): boolean {
  return WORLD_SWITCH_RE.test(`${genre ?? ""} ${subGenre ?? ""}`);
}

export interface BridgeVolume {
  idx: number;
  title: string;
  from: number;
  to: number;
  goal: string;
  endingState: string;
  handoff: string;
  climax: string;
  beats: Beat[];
  cast: string[];
  ops: Op[];
}

export function readBridgeVolume(projectId: string, volumeIdx: number, db: Db): BridgeVolume | null {
  const row = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter, goal FROM outline_volume WHERE project_id = ? AND idx = ?`)
    .get(projectId, volumeIdx) as
    | { idx: number; title: string; from_chapter: number; to_chapter: number; goal: string }
    | undefined;
  if (!row) return null;
  const vo = db
    .prepare(
      `SELECT beats_json, climax, cast_json, foreshadow_ops_json, ending_state
       FROM volume_outline WHERE project_id = ? AND volume_idx = ?`,
    )
    .get(projectId, volumeIdx) as
    | {
        beats_json: string | null;
        climax: string | null;
        cast_json: string | null;
        foreshadow_ops_json: string | null;
        ending_state: string | null;
      }
    | undefined;
  const detail = db
    .prepare(`SELECT detail_json FROM volume_outline_detail WHERE project_id = ? AND volume_idx = ?`)
    .get(projectId, volumeIdx) as { detail_json: string | null } | undefined;
  const d = parseJson<{ handoffToNext?: string }>(detail?.detail_json, {});
  return {
    idx: row.idx,
    title: row.title,
    from: row.from_chapter,
    to: row.to_chapter,
    goal: row.goal,
    endingState: vo?.ending_state ?? "",
    handoff: d.handoffToNext ?? "",
    climax: vo?.climax ?? "",
    beats: parseJson<Beat[]>(vo?.beats_json, []),
    cast: parseJson<string[]>(vo?.cast_json, []),
    ops: parseJson<Op[]>(vo?.foreshadow_ops_json, []),
  };
}

/**
 * 上一卷自己埋下、到这一卷还没收的伏笔。
 *
 * 只算上一卷区间内埋的：更早几卷一直拖着不收，是那一卷自己的问题，
 * 不该每一卷都重复报一遍（33 卷的书会刷成噪音）。
 */
export function unresolvedFromPrevious(projectId: string, prevIdx: number, db: Db) {
  const prev = readBridgeVolume(projectId, prevIdx, db);
  if (!prev) return [];
  const fsRows = db
    .prepare(
      `SELECT key, title, plant_chapter FROM foreshadow
       WHERE project_id = ? AND plant_chapter BETWEEN ? AND ?`,
    )
    .all(projectId, prev.from, prev.to) as { key: string; title: string; plant_chapter: number }[];
  const paid = new Set(prev.ops.filter((o) => o.action === "payoff").map((o) => norm(o.key)));
  return fsRows.filter((f) => !paid.has(norm(f.key)));
}

/**
 * 给模型看的「上一卷怎么收的」：结尾状态、留给下一卷的钩子、最后两个节拍、
 * 本卷必须延续的人物与未收伏笔。空串表示第一卷（没有上一卷）。
 */
export function renderVolumeBridge(projectId: string, volumeIdx: number, db: Db): string {
  if (volumeIdx <= 1) return "";
  const prev = readBridgeVolume(projectId, volumeIdx - 1, db);
  if (!prev) return "";
  const lines: string[] = [];
  lines.push(`【上一卷怎么收的 · 第 ${prev.idx} 卷《${prev.title}》（第 ${prev.from}–${prev.to} 章）`);

  const lastWritten = db
    .prepare(
      `SELECT chapter_idx, goal FROM outline_chapter
       WHERE project_id = ? AND chapter_idx <= ? ORDER BY chapter_idx DESC LIMIT 2`,
    )
    .all(projectId, prev.to) as { chapter_idx: number; goal: string }[];

  if (prev.climax) lines.push(`- 卷末高潮：${clip(prev.climax, 80)}`);
  if (prev.endingState) lines.push(`- 卷末状态：${clip(prev.endingState, 120)}`);
  else if (lastWritten.length) {
    lines.push(`- 卷末情况（取自章纲）：${lastWritten.map((c) => `第 ${c.chapter_idx} 章「${clip(c.goal, 40)}」`).join("；")}`);
  }
  const tailBeats = prev.beats.slice(-2).map((b) => `「${b.title}」${clip(b.summary, 40)}`);
  if (tailBeats.length) lines.push(`- 收尾两拍：${tailBeats.join(" → ")}`);
  if (prev.handoff) lines.push(`- 留给下一卷的钩子（本卷必须接住，可以延后但不能装作不存在）：${clip(prev.handoff, 160)}`);

  const cast = prev.cast.filter(Boolean);
  if (cast.length) lines.push(`- 上一卷在场人物：${cast.slice(0, 10).join("、")}（要继续跟着走的写进本卷 cast）`);

  const open = unresolvedFromPrevious(projectId, volumeIdx - 1, db).slice(0, 6);
  if (open.length) {
    lines.push(
      `- 上一卷埋下、还没收的伏笔：${open.map((f) => `「${f.title || f.key}」(第 ${f.plant_chapter} 章)`).join("、")}` +
        "（本卷要么 advance/payoff，要么明确说明为什么先放着）",
    );
  }

  if (isWorldSwitchStory(readProjectGenre(projectId, db).genre, readProjectGenre(projectId, db).subGenre)) {
    lines.push(
      "- 本书是换世界型（快穿/无限流）：本卷是换世界，开头必须先交代三件事——原主身份与处境、本轮任务与世界规则、上个世界带过来的遗留（积分/道具/因果/承诺）",
    );
  }
  lines.push("以上是本卷开头必须接住的东西；直接另起一摊会让读者觉得换书了。");
  return lines.join("\n");
}

function readProjectGenre(projectId: string, db: Db): { genre: string; subGenre: string } {
  const row = db.prepare(`SELECT genre, sub_genre FROM project WHERE id = ?`).get(projectId) as
    | { genre: string | null; sub_genre: string | null }
    | undefined;
  return { genre: row?.genre ?? "", subGenre: row?.sub_genre ?? "" };
}

export interface BridgeCheckInput {
  /** 本卷目标/冲突/高潮/节拍拼起来的一段文字 */
  text: string;
  /** 本卷开头两拍（用来判断有没有接住上一卷的收尾状态） */
  opening?: string;
  ops: Op[];
  cast?: string[];
}

export interface BridgeCheckResult {
  issues: BridgeIssue[];
  checked: number;
}

/**
 * 卷与卷的衔接检查。第一卷没有上一卷，返回空。
 *
 * 全部是 warn：衔接可以有意留白（比如刻意时间跳跃），但作者要知道自己跳了。
 */
export function bridgeIssues(
  projectId: string,
  volumeIdx: number,
  db: Db,
  cur: BridgeCheckInput,
): BridgeCheckResult {
  const issues: BridgeIssue[] = [];
  let checked = 0;
  if (volumeIdx <= 1) return { issues, checked };

  const prev = readBridgeVolume(projectId, volumeIdx - 1, db);
  if (!prev) return { issues, checked };

  const opening = `${cur.opening ?? ""} ${cur.text}`;

  // 1. 上一卷留的钩子有没有被接住
  if (prev.handoff) {
    checked++;
    if (overlapRatio(prev.handoff, cur.text) < 0.15) {
      issues.push({
        level: "warn",
        code: "bridge",
        message: `上一卷卷末留的钩子「${clip(prev.handoff, 40)}」在本卷目标/节拍里没接住，读者会觉得断了`,
      });
    }
  }

  // 2. 上一卷的收尾状态有没有被承接
  if (prev.endingState) {
    checked++;
    if (overlapRatio(prev.endingState, opening) < 0.1) {
      issues.push({
        level: "warn",
        code: "bridge",
        message: `上一卷收在「${clip(prev.endingState, 40)}」，本卷开头没有承接这个处境`,
      });
    }
  }

  // 3. 换世界型题材：必须交代原主/任务/上个世界遗留
  const { genre, subGenre } = readProjectGenre(projectId, db);
  if (isWorldSwitchStory(genre, subGenre)) {
    checked++;
    const hit = WORLD_SWITCH_KEYS.filter((k) => opening.includes(k));
    if (hit.length < 2) {
      issues.push({
        level: "warn",
        code: "bridge",
        message:
          "换世界型题材（快穿/无限流）换卷时要先交代原主身份、本轮任务与上个世界的遗留，本卷开头只提到" +
          (hit.length ? `「${hit.join("」「")}」` : "以上都没有"),
      });
    }
  }

  // 4. 上一卷埋下的伏笔，本卷既没推进也没回收（合并成一条，避免一卷刷出七八条同类警告）
  const open = unresolvedFromPrevious(projectId, volumeIdx - 1, db);
  const droppedLines: string[] = [];
  for (const f of open) {
    checked++;
    const touched = cur.ops.some((o) => norm(o.key).includes(norm(f.key)) || norm(f.key).includes(norm(o.key)));
    const mentioned = overlapRatio(f.key, cur.text) >= 0.6;
    if (!touched && !mentioned) droppedLines.push(`「${clip(f.title || f.key, 16)}」`);
  }
  if (droppedLines.length) {
    issues.push({
      level: "warn",
      code: "bridge",
      message:
        `上一卷埋的 ${droppedLines.length} 条伏笔本卷既不推进也不回收：${droppedLines.slice(0, 4).join("、")}` +
        `${droppedLines.length > 4 ? ` 等 ${droppedLines.length} 条` : ""}。要么在本卷 advance/payoff，要么明确交代为什么先放着` +
        (isWorldSwitchStory(genre, subGenre)
          ? "（换世界型题材：上一个世界的线最好在世界收尾时收干净，或在本卷开头一句话交代它们随世界结束而关闭）"
          : ""),
    });
  }

  // 5. 上一卷在场的人物，本卷直接消失（主角除外）。
  //    换世界型题材每个世界的人都换一批，硬要求延续只会变成噪音，所以跳过。
  if (isWorldSwitchStory(genre, subGenre)) {
    return { issues, checked };
  }
  const protag = db
    .prepare(`SELECT name FROM character WHERE project_id = ? AND role = 'protagonist' LIMIT 1`)
    .get(projectId) as { name: string } | undefined;
  const skip = new Set([protag?.name ?? "", "主角"].filter(Boolean).map(norm));
  const curCast = (cur.cast ?? []).map(norm);
  const dropped = prev.cast
    .filter((n) => n && !skip.has(norm(n)))
    .filter((n) => !curCast.includes(norm(n)) && overlapRatio(n, cur.text) < 0.6);
  if (dropped.length) {
    checked++;
    issues.push({
      level: "warn",
      code: "bridge",
      message: `上一卷还在场的「${dropped.slice(0, 3).join("、")}」本卷没提也没交代去向`,
    });
  }

  return { issues, checked };
}
