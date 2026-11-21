import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { collectBalancePoints, type BalancePoint } from "../audit/ledgerChain.ts";
import { applyPatches, type PatchProposal } from "../audit/patch.ts";
import { cnNumbers } from "../state/state.ts";

/**
 * 数值链裁决器：把「跨章余额互斥」从逐条 LLM 补丁，改成「作者选一次锚点，程序算全链」。
 *
 * 只处理可加性指标（积分 / 寿命）：这类数值满足「上一章余额 ± 本章收支 = 本章余额」，
 * 程序可以确定性地顺推/逆推。融合度、清醒度、倒计时等不是可加量，不在这里处理。
 */

export const CHAIN_METRICS = ["积分", "寿命"] as const;
export type ChainMetric = (typeof CHAIN_METRICS)[number];

const NUM_RE = /\d{1,3}:\d{2}(?::\d{2})?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?/g;

export interface ChainChapter {
  chapter: number;
  /** 本章结束时的余额（transition 的终值优先，其次最后一个 balance） */
  canonical: number | null;
  /** 本章写明的余额变化量（transition 终值 - 起值） */
  delta: number | null;
  points: BalancePoint[];
  /** 本章内部出现多个终值，互相矛盾 */
  conflict: boolean;
  /** 本章正文，用于把短引文扩展到唯一整句 */
  content: string;
}

export interface ChainView {
  metric: ChainMetric;
  chapters: ChainChapter[];
  conflicts: number;
  /** 默认锚点：最后一个有余额的章 */
  defaultAnchor: number | null;
}

export interface ChainEdit {
  chapter: number;
  /** 原始命中短句（展示用） */
  quote: string;
  /** 实际用于定位的文本：引文不唯一时扩展成所在整句 */
  find: string;
  /** 定位文本替换后的结果 */
  replace: string;
  from: number[];
  to: number[];
  reason: string;
}

export interface ChainWarning {
  chapter?: number;
  message: string;
}

export interface ChainPlan {
  metric: ChainMetric;
  anchorChapter: number;
  chapters: ChainChapter[];
  edits: ChainEdit[];
  warnings: ChainWarning[];
}

function tokenValue(raw: string): number {
  if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(raw)) {
    const p = raw.split(":").map(Number);
    return p.length === 2 ? p[0] * 60 + p[1] : p[0] * 3600 + p[1] * 60 + p[2];
  }
  return Number(raw.replace(/,/g, ""));
}

function formatLike(value: number, raw: string): string {
  if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(raw)) {
    const sec = Math.max(0, Math.round(value));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }
  if (raw.includes(",")) return Math.round(value).toLocaleString("en-US");
  return String(Math.round(value * 100) / 100);
}

/** 在 quote 里按顺序把 from[i] 对应的数字 token 换成 to[i]；找不到就不改 */
function replaceValues(quote: string, from: number[], to: number[]): string | null {
  const tokens = [...quote.matchAll(NUM_RE)];
  const picks: { start: number; end: number; raw: string; value: number }[] = [];
  let cursor = 0;
  for (const target of from) {
    let found = -1;
    for (let i = cursor; i < tokens.length; i++) {
      const raw = tokens[i][0];
      if (Math.abs(tokenValue(raw) - target) < 1e-6) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    const m = tokens[found];
    picks.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, raw: m[0], value: tokenValue(m[0]) });
    cursor = found + 1;
  }
  if (picks.length !== to.length) return null;
  let out = "";
  let last = 0;
  for (let i = 0; i < picks.length; i++) {
    out += quote.slice(last, picks[i].start) + formatLike(to[i], picks[i].raw);
    last = picks[i].end;
  }
  return out + quote.slice(last);
}

function countHits(hay: string, needle: string, cap = 2): number {
  let from = 0;
  let n = 0;
  while (n < cap) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    n++;
    from = at + needle.length;
  }
  return n;
}

const CN_RUN_RE = /[零一二三四五六七八九十百千万亿两]{2,}/g;

/** 正文里可能用中文数字重述同一笔余额（如「一千一百五」），这些不是数字 token，程序改不到 */
function chineseMentions(content: string, values: number[]): string[] {
  const hits = new Set<string>();
  for (const m of content.matchAll(CN_RUN_RE)) {
    const nums = cnNumbers(m[0]);
    if (values.some((v) => nums.some((n) => Math.abs(n - v) < 0.5))) hits.add(m[0]);
  }
  return [...hits];
}

const SENTENCE_BREAKS = "。！？\n";

function sentenceAround(content: string, pos: number): { start: number; text: string } | null {
  if (pos < 0 || pos >= content.length) return null;
  let start = pos;
  while (start > 0 && !SENTENCE_BREAKS.includes(content[start - 1])) start--;
  let end = pos;
  while (end < content.length && !SENTENCE_BREAKS.includes(content[end])) end++;
  if (end < content.length) end++;
  const text = content.slice(start, end);
  return text ? { start, text } : null;
}

/**
 * 余额短句常常在同一章出现多次（同一句话被复述），直接拿它当 find 会被 patch 校验拒收。
 * 这里按出现顺序逐个定位：先试原句，再扩到所在整句，再扩到前后若干字，直到这段文本在全文唯一。
 * nth 用来区分「同一章里第几次出现同一个短句」。
 */
function locateUnique(content: string, quote: string, nth: number): { find: string; offset: number } | null {
  if (countHits(content, quote) === 1 && nth === 0) return { find: quote, offset: 0 };
  let at = content.indexOf(quote);
  let seen = 0;
  while (at >= 0) {
    if (seen === nth) {
      const candidates: { start: number; text: string }[] = [];
      const sent = sentenceAround(content, at + Math.floor(quote.length / 2));
      if (sent) candidates.push(sent);
      for (const pad of [60, 120, 240, 480]) {
        const start = Math.max(0, at - pad);
        candidates.push({ start, text: content.slice(start, Math.min(content.length, at + quote.length + pad)) });
      }
      for (const c of candidates) {
        if (countHits(content, c.text) === 1) return { find: c.text, offset: at - c.start };
      }
      return null;
    }
    seen++;
    at = content.indexOf(quote, at + 1);
  }
  return null;
}

/** 在 find 文本里只替换落在 quote 范围内的数字 token，避免误改整句里的其他数字 */
function replaceInWindow(find: string, offset: number, quote: string, from: number[], to: number[]): string | null {
  const end = offset + quote.length;
  const tokens = [...find.matchAll(NUM_RE)].filter((m) => {
    const i = m.index ?? 0;
    return i >= offset && i < end;
  });
  const picks: { start: number; end: number; raw: string }[] = [];
  let cursor = 0;
  for (const target of from) {
    let found = -1;
    for (let i = cursor; i < tokens.length; i++) {
      if (Math.abs(tokenValue(tokens[i][0]) - target) < 1e-6) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    const m = tokens[found];
    picks.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, raw: m[0] });
    cursor = found + 1;
  }
  if (picks.length !== to.length) return null;
  let out = "";
  let last = 0;
  for (let i = 0; i < picks.length; i++) {
    out += find.slice(last, picks[i].start) + formatLike(to[i], picks[i].raw);
    last = picks[i].end;
  }
  return out + find.slice(last);
}

export function buildChain(projectId: string, metric: ChainMetric, db: Db = ensureMigrated()): ChainView {
  const points = collectBalancePoints(projectId, metric, db).filter((p) => p.kind !== "delta");
  const contents = new Map<number, string>(
    (
      db
        .prepare("SELECT chapter_idx, content FROM chapter WHERE project_id = ?")
        .all(projectId) as unknown as { chapter_idx: number; content: string }[]
    ).map((r) => [r.chapter_idx, r.content]),
  );
  const byChapter = new Map<number, BalancePoint[]>();
  for (const p of points) {
    const list = byChapter.get(p.chapter) ?? [];
    list.push(p);
    byChapter.set(p.chapter, list);
  }

  const chapters: ChainChapter[] = [...byChapter.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([chapter, list]) => {
      const transitions = list.filter((p) => p.kind === "transition");
      const balances = list.filter((p) => p.kind === "balance");
      const lastTransition = transitions.at(-1);
      const canonical = lastTransition
        ? (lastTransition.values.at(-1) ?? null)
        : balances.length
          ? (balances.at(-1)!.values[0] ?? null)
          : null;
      const delta = lastTransition ? (lastTransition.values.at(-1) ?? 0) - (lastTransition.values[0] ?? 0) : null;
      const ends = [
        ...balances.map((p) => p.values[0]),
        ...transitions.map((p) => p.values.at(-1)!),
      ].filter((v) => Number.isFinite(v));
      const conflict =
        new Set(ends).size > 1 &&
        !delta &&
        !/(?:\+|＋)\s*\d|扣除|扣掉|奖励|消耗|支出|收入|预扣|返还|结算|到账|入账/.test(
          contents.get(chapter) ?? "",
        );
      return { chapter, canonical, delta, points: list, conflict, content: contents.get(chapter) ?? "" };
    });

  const conflicts = chapters.filter((c) => c.conflict).length;
  const defaultAnchor = [...chapters].reverse().find((c) => c.canonical !== null)?.chapter ?? null;
  return { metric, chapters, conflicts, defaultAnchor };
}

export function planChain(view: ChainView, anchorChapter?: number): ChainPlan {
  const chapters = [...view.chapters].sort((a, b) => a.chapter - b.chapter);
  const warnings: ChainWarning[] = [];
  if (!chapters.some((c) => c.canonical !== null)) {
    return { metric: view.metric, anchorChapter: 0, chapters, edits: [], warnings: [{ message: "没有找到任何余额句，无法建立数值链" }] };
  }

  // 链在「缺章」处断开：第 2 章和第 4 章之间没有第 3 章余额句，就不知道第 3 章花了多少，
  // 跨这个缺口硬对齐会把早期章节改成错的数。只在连续的章节段内传播。
  const segments: ChainChapter[][] = [];
  for (const ch of chapters) {
    const last = segments.at(-1)?.at(-1);
    if (last && ch.chapter === last.chapter + 1) segments.at(-1)!.push(ch);
    else segments.push([ch]);
  }
  for (let i = 1; i < segments.length; i++) {
    warnings.push({
      chapter: segments[i][0].chapter,
      message: `第 ${segments[i - 1].at(-1)!.chapter} 章与第 ${segments[i][0].chapter} 章之间缺余额句或中间章，链在此断开、不做跨缺口对齐`,
    });
  }

  const expected = new Map<number, number>();
  const planSegments: { segment: ChainChapter[]; anchor: number }[] = [];

  for (const segment of segments) {
    const withValue = segment.filter((c) => c.canonical !== null);
    if (withValue.length === 0) continue;
    const anchorInSegment =
      anchorChapter !== undefined ? withValue.find((c) => c.chapter === anchorChapter)?.chapter : undefined;
    const localAnchor = anchorInSegment ?? withValue.at(-1)!.chapter;
    planSegments.push({ segment, anchor: localAnchor });
    const idx = segment.findIndex((c) => c.chapter === localAnchor);
    expected.set(localAnchor, segment[idx].canonical!);

    for (let i = idx + 1; i < segment.length; i++) {
      const ch = segment[i];
      const prev = expected.get(segment[i - 1].chapter);
      if (prev === undefined) continue;
      if (ch.delta !== null) {
        expected.set(ch.chapter, prev + ch.delta);
      } else {
        expected.set(ch.chapter, prev);
        if (ch.canonical !== null && Math.abs(ch.canonical - prev) > 0.5) {
          warnings.push({ chapter: ch.chapter, message: `第 ${ch.chapter} 章余额 ${ch.canonical} 与上一章 ${prev} 不一致，且没有写明收支；按「余额不变」对齐` });
        }
      }
    }

    for (let i = idx - 1; i >= 0; i--) {
      const ch = segment[i];
      const next = segment[i + 1];
      const nextExpected = expected.get(next.chapter);
      if (nextExpected === undefined) continue;
      if (next.delta !== null) {
        expected.set(ch.chapter, nextExpected - next.delta);
      } else {
        expected.set(ch.chapter, nextExpected);
        if (ch.canonical !== null && Math.abs(ch.canonical - nextExpected) > 0.5) {
          warnings.push({ chapter: ch.chapter, message: `第 ${ch.chapter} 章余额 ${ch.canonical} 与后一章 ${nextExpected} 不一致，且没有写明收支；按「余额不变」对齐` });
        }
      }
    }
  }

  const anchor = planSegments.find((s) => s.anchor === anchorChapter)?.anchor ?? planSegments.at(-1)?.anchor ?? 0;

  const edits: ChainEdit[] = [];
  for (const ch of chapters) {
    const want = expected.get(ch.chapter);
    if (want === undefined) continue;
    if (want < 0) {
      warnings.push({ chapter: ch.chapter, message: `对齐后第 ${ch.chapter} 章余额为负（${want}）；若设定允许欠债可忽略` });
    }
    // 只改「章末余额」，不平移章内更早的历史数值：
    // 更早的面板数字通常有它自己的收支过程，整体平移会编造剧情里不存在的金额。
    const offset = ch.canonical !== null ? want - ch.canonical : 0;
    if (Math.abs(offset) < 0.5) continue;
    const transitions = ch.points.filter((p) => p.kind === "transition");
    const balances = ch.points.filter((p) => p.kind === "balance");
    const target = transitions.at(-1) ?? balances.at(-1);
    if (!target) continue;
    const to = target.values.map((v) => v + offset);
    const changedValues: number[] = [];
    let changed = false;
    // 同一句余额可能在本章被复述多次（系统面板重复播报），每一处都要改，否则对账仍会打架
    const hits = Math.max(1, countHits(ch.content, target.quote, 20));
    for (let nth = 0; nth < hits; nth++) {
      const located = locateUnique(ch.content, target.quote, nth);
      if (!located) {
        warnings.push({ chapter: ch.chapter, message: `第 ${ch.chapter} 章「${target.quote.slice(0, 24)}…」第 ${nth + 1} 处在正文里不唯一，未生成修改` });
        continue;
      }
      const replace = replaceInWindow(located.find, located.offset, target.quote, target.values, to);
      if (!replace) {
        warnings.push({ chapter: ch.chapter, message: `第 ${ch.chapter} 章「${target.quote.slice(0, 24)}…」找不到对应数字，未生成修改` });
        continue;
      }
      edits.push({
        chapter: ch.chapter,
        quote: target.quote,
        find: located.find,
        replace,
        from: target.values,
        to,
        reason: target.kind === "transition" ? "数值链对齐（章末收支两端一起改）" : "数值链对齐（章末余额）",
      });
      changedValues.push(...target.values);
      changed = true;
    }
    if (changed && ch.points.length > 1) {
      warnings.push({
        chapter: ch.chapter,
        message: `第 ${ch.chapter} 章另有 ${ch.points.length - 1} 处历史余额未改动；若按收支推算仍对不上，请用台账修正或人工确认`,
      });
    }
    if (changedValues.length > 0) {
      const cnHits = chineseMentions(ch.content, changedValues);
      if (cnHits.length > 0) {
        warnings.push({
          chapter: ch.chapter,
          message: `第 ${ch.chapter} 章正文还用中文数字写了同一笔（${cnHits.slice(0, 3).join("、")}），本次只改阿拉伯数字，需人工同步`,
        });
      }
    }
  }

  return { metric: view.metric, anchorChapter: anchor, chapters, edits, warnings };
}

export interface ChainApplyResult {
  applied: number;
  rejected: number;
  chapters: number[];
  rejectedDetail: { chapter: number; find: string; reason: string }[];
}

/** 按章分组应用；每章一个 all-or-nothing 批次，失败不影响其他章 */
export function applyChainPlan(projectId: string, plan: ChainPlan, db: Db = ensureMigrated()): ChainApplyResult {
  const byChapter = new Map<number, ChainEdit[]>();
  for (const e of plan.edits) {
    const list = byChapter.get(e.chapter) ?? [];
    list.push(e);
    byChapter.set(e.chapter, list);
  }
  let applied = 0;
  let rejected = 0;
  const chapters: number[] = [];
  const rejectedDetail: ChainApplyResult["rejectedDetail"] = [];
  for (const [chapter, edits] of [...byChapter.entries()].sort((a, b) => a[0] - b[0])) {
    const patches: PatchProposal[] = edits.map((e) => ({
      chapter,
      find: e.find,
      replace: e.replace,
      reason: e.reason,
    }));
    const res = applyPatches(projectId, patches, db, { note: `数值链对齐（锚点第 ${plan.anchorChapter} 章）` });
    applied += res.applied.length;
    rejected += res.rejected.length;
    if (res.applied.length) chapters.push(chapter);
    for (const r of res.rejected) rejectedDetail.push({ chapter: r.chapter, find: r.find, reason: r.reason });
  }
  return { applied, rejected, chapters, rejectedDetail };
}

