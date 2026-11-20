import type { AuditIssue } from "./audit.ts";

/**
 * 定位辅助：把「模型很难猜中的定位」变成「程序先找好候选，模型只负责选」。
 *
 * 三件事：
 * 1. 证据锚点：检测阶段已经核对过证据原句确实在正文里，把原句连上下文一起交给模型，模型可直接复制。
 * 2. 数值索引：把本章所有含数值/状态的句子列出来，模型改数字时不用在几千字里翻。
 * 3. 最近片段：模型给出的 find 对不上原文时，找出最接近的几句作为反馈，逼它照抄。
 */

const METRIC = /(积分|余额|倒计时|清醒度|意识稳定|融合度|完整度|污染率|寿命|阶位|等级)/;

export interface Anchor {
  chapter: number;
  quote: string;
  before: string;
  after: string;
}

export interface ChapterText {
  chapter_idx: number;
  content: string;
}

export function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let at = hay.indexOf(needle);
  while (at >= 0) {
    n += 1;
    if (n > 1) return n;
    at = hay.indexOf(needle, at + needle.length);
  }
  return n;
}

/** 证据原句（检测时已核对存在）在正文中的位置与上下文 */
export function findAnchors(rows: ChapterText[], issue: AuditIssue): Anchor[] {
  const byChapter = new Map(rows.map((r) => [r.chapter_idx, r.content]));
  const out: Anchor[] = [];
  for (const ev of issue.evidence ?? []) {
    const content = byChapter.get(ev.chapter);
    if (!content) continue;
    const quote = ev.quote.trim();
    if (!quote) continue;
    const at = content.indexOf(quote);
    if (at < 0) continue;
    out.push({
      chapter: ev.chapter,
      quote,
      before: content.slice(Math.max(0, at - 120), at),
      after: content.slice(at + quote.length, at + quote.length + 120),
    });
  }
  return out;
}

/**
 * 数值索引：按行/按【】块提取含数值或状态的句子（去重、每条 ≤200 字）。
 * 只作为定位线索，不改变任何正文。
 */
export function numericIndex(rows: ChapterText[], limitPerChapter = 30): { chapter: number; lines: string[] }[] {
  return rows.map((r) => {
    const seen = new Set<string>();
    const lines: string[] = [];
    const push = (s: string) => {
      const t = s.trim();
      if (!t || t.length > 240 || seen.has(t)) return;
      if (!METRIC.test(t)) return;
      seen.add(t);
      lines.push(t);
    };
    // 先按句/行切，保留含指标词的短句
    for (const seg of r.content.split(/\n+/)) push(seg);
    for (const m of r.content.matchAll(/【[^】]{2,200}】/g)) push(m[0]);
    return { chapter: r.chapter_idx, lines: lines.slice(0, limitPerChapter) };
  });
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = s.replace(/\s+/g, "");
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

function jaccard(a: Map<string, number>, b: Map<string, number>): number {
  let inter = 0;
  let union = a.size;
  for (const [g, n] of b) {
    const m = a.get(g) ?? 0;
    if (m > 0) inter += Math.min(m, n);
    else union += n;
  }
  return union === 0 ? 0 : inter / union;
}

/** 在正文里找和 find 最像的 k 段原文（按字符二元组相似度），用于拒收后的反馈 */
export function nearestSnippets(content: string, find: string, k = 3): string[] {
  const target = find.replace(/\s+/g, "");
  if (!target) return [];
  const len = Math.min(Math.max(target.length, 12), 200);
  const step = Math.max(8, Math.floor(len / 3));
  const want = bigrams(target);
  const scored: { text: string; score: number }[] = [];
  for (let i = 0; i + len <= content.length; i += step) {
    const win = content.slice(i, i + len);
    if (!/[\u4e00-\u9fa5]/.test(win)) continue;
    const score = jaccard(want, bigrams(win));
    if (score >= 0.15) scored.push({ text: win.trim(), score });
  }
  scored.sort((a, b) => b.score - a.score);
  const out: string[] = [];
  for (const s of scored) {
    if (out.some((o) => o.slice(0, 20) === s.text.slice(0, 20))) continue;
    out.push(s.text);
    if (out.length >= k) break;
  }
  return out;
}

/** 把拒收原因 + 最接近的原文片段拼成给模型的修正提示 */
export function rejectionFeedback(rows: ChapterText[], rejected: { chapter: number; find: string; reason: string }[]): string {
  const byChapter = new Map(rows.map((r) => [r.chapter_idx, r.content]));
  const parts: string[] = [];
  for (const r of rejected.slice(0, 4)) {
    const content = byChapter.get(r.chapter) ?? "";
    const near = nearestSnippets(content, r.find);
    parts.push(
      `第${r.chapter}章：${r.reason}（你写的片段以「${r.find.slice(0, 30)}」开头）` +
        (near.length ? `\n最接近的原文是：\n${near.map((n, i) => `  (${i + 1}) ${n}`).join("\n")}` : ""),
    );
  }
  return `${parts.join("\n")}\n请从上文的原文里逐字复制片段，不要自己改写或省略标点。`;
}

export interface ItemTrace {
  name: string;
  states: { chapter: number; status: string; holder?: string }[];
}

/**
 * 物品时间线：直接从章节状态卡里读「某物品每章是什么状态」，
 * 用来让模型看清「第 5 章已碎、第 6 章还在用」这类跨章矛盾，而不是让它在正文里自己找。
 */
export function itemTimeline(
  rows: { chapter_idx: number; state_json: string | null }[],
  issueText: string,
  maxItems = 8,
): ItemTrace[] {
  const byName = new Map<string, ItemTrace>();
  for (const r of rows) {
    if (!r.state_json) continue;
    let parsed: { items?: { name?: string; status?: string; holder?: string }[] };
    try {
      parsed = JSON.parse(r.state_json);
    } catch {
      continue;
    }
    for (const it of parsed.items ?? []) {
      const name = (it.name ?? "").trim();
      if (!name) continue;
      const status = (it.status ?? "unknown").trim();
      const trace = byName.get(name) ?? { name, states: [] };
      trace.states.push({ chapter: r.chapter_idx, status, holder: it.holder });
      byName.set(name, trace);
    }
  }
  const mentioned = (name: string) => issueText.includes(name);
  const list = [...byName.values()]
    .filter((t) => t.states.length >= 2 || mentioned(t.name))
    .sort((a, b) => (mentioned(b.name) ? 1 : 0) - (mentioned(a.name) ? 1 : 0) || a.name.localeCompare(b.name))
    .slice(0, maxItems);
  return list;
}

