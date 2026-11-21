import type { Db } from "../db/driver.ts";
import { collectBalancePoints, type BalancePoint } from "../audit/ledgerChain.ts";
import { applyPatches, type ApplyPatchesResult } from "../audit/patch.ts";

const NON_NEGATIVE_METRICS = ["积分", "寿命", "融合度", "清醒度", "意识稳定性", "完整度", "污染率"];

/**
 * 结算算术对平：只处理「能算出来」的余额。
 *
 * 规则：
 * - 只在同一指标、同一章内有明确 transition（「余额 A → B」）时才推；
 * - 期望余额 = 上一章末余额 + 本章所有 transition 的 (终值 - 起值)；
 * - 改的是本章的 balance 句（「当前积分：X」），不碰收支句、不碰历史余额；
 * - 期望为负且指标不可为负时不动（欠债机制交给作者）；
 * - find 必须在本章唯一，否则跳过。
 */
export interface ArithmeticEdit {
  chapter: number;
  metric: string;
  kind: "balance" | "transition";
  find: string;
  replace: string;
  from: number;
  to: number;
}

const VALUE_RE = /-?\d[\d,]*/g;

function formatLike(value: number, sample: string): string {
  const neg = value < 0;
  const abs = Math.abs(value);
  const s = sample.includes(",") ? abs.toLocaleString("en-US") : String(abs);
  return neg ? `-${s}` : s;
}

function replaceValueInText(text: string, from: number, to: number): string | null {
  const re = new RegExp(VALUE_RE.source, "g");
  let m: RegExpExecArray | null;
  let replaced = false;
  let out = "";
  let last = 0;
  while ((m = re.exec(text))) {
    const raw = m[0]!;
    const value = Number(raw.replace(/,/g, ""));
    out += text.slice(last, m.index);
    if (!replaced && value === from) {
      out += formatLike(to, raw);
      replaced = true;
    } else {
      out += raw;
    }
    last = m.index + raw.length;
  }
  out += text.slice(last);
  return replaced ? out : null;
}

function countOccurrences(hay: string, needle: string): number {
  let count = 0;
  let at = 0;
  while (count < 2) {
    const i = hay.indexOf(needle, at);
    if (i < 0) break;
    count++;
    at = i + 1;
  }
  return count;
}

/**
 * 补丁要求 find 至少 6 字且全文唯一；「余额：0」这类短句要扩到所在整句 / 前后窗口。
 * 替换只发生在原 quote 覆盖的区间内，避免误改句子里的其它数字。
 */
function expandFind(content: string, quote: string, from: number, to: number): { find: string; replace: string } | null {
  const at = content.indexOf(quote);
  if (at < 0) return null;
  const candidates: { text: string; start: number }[] = [];
  const pushSentence = () => {
    let s = at;
    while (s > 0 && !/[。！？\n]/.test(content[s - 1]!)) s--;
    let e = at + quote.length;
    while (e < content.length && !/[。！？\n]/.test(content[e]!)) e++;
    if (e < content.length) e++;
    candidates.push({ text: content.slice(s, e), start: s });
  };
  pushSentence();
  for (const pad of [12, 24, 48, 96, 192]) {
    const s = Math.max(0, at - pad);
    const e = Math.min(content.length, at + quote.length + pad);
    candidates.push({ text: content.slice(s, e), start: s });
  }
  for (const c of candidates) {
    if (c.text.length < 6) continue;
    if (countOccurrences(content, c.text) !== 1) continue;
    const offsetInFind = at - c.start;
    const head = c.text.slice(0, offsetInFind);
    const mid = c.text.slice(offsetInFind, offsetInFind + quote.length);
    const tail = c.text.slice(offsetInFind + quote.length);
    const replacedMid = replaceValueInText(mid, from, to);
    if (!replacedMid) continue;
    return { find: c.text, replace: head + replacedMid + tail };
  }
  return null;
}

interface ChapterPoints {
  transitions: BalancePoint[];
  balances: BalancePoint[];
  end: number | null;
}

function groupPoints(points: BalancePoint[]): Map<number, ChapterPoints> {
  const map = new Map<number, ChapterPoints>();
  for (const p of points) {
    const row = map.get(p.chapter) ?? { transitions: [], balances: [], end: null };
    if (p.kind === "transition" && p.values.length >= 2) row.transitions.push(p);
    else if (p.kind === "balance" && p.values.length) row.balances.push(p);
    map.set(p.chapter, row);
  }
  for (const row of map.values()) {
    if (row.transitions.length) row.end = row.transitions[row.transitions.length - 1]!.values.at(-1)!;
    else if (row.balances.length) row.end = row.balances[row.balances.length - 1]!.values.at(-1)!;
  }
  return map;
}

/**
 * 只对给定章生成算术修复方案；不写库。
 */
export function planArithmeticRepair(
  projectId: string,
  chapterIdx: number,
  db: Db,
  metrics: string[] = ["积分", "寿命"],
): ArithmeticEdit[] {
  const chapters = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND word_count > 300 AND chapter_idx <= ?
        ORDER BY chapter_idx`,
    )
    .all(projectId, chapterIdx) as { chapter_idx: number; content: string }[];
  const contentOf = new Map(chapters.map((c) => [c.chapter_idx, c.content]));
  const target = contentOf.get(chapterIdx);
  if (!target) return [];

  const edits: ArithmeticEdit[] = [];
  for (const metric of metrics) {
    const points = collectBalancePoints(projectId, metric, db).filter((p) => p.chapter <= chapterIdx);
    const grouped = groupPoints(points);
    let prevEnd: number | null = null;
    for (const [chapter, row] of [...grouped.entries()].sort((a, b) => a[0] - b[0])) {
      if (chapter < chapterIdx) {
        if (row.end != null) prevEnd = row.end;
        continue;
      }
      // 本章：需要上一章末余额 + 明确 transition 才能推
      if (prevEnd == null || !row.transitions.length) break;
      const delta = row.transitions.reduce((sum, t) => sum + (t.values.at(-1)! - t.values[0]!), 0);
      const expected = prevEnd + delta;
      if (expected < 0 && NON_NEGATIVE_METRICS.includes(metric)) break;
      const content = contentOf.get(chapter) ?? "";
      const transitionQuotes = row.transitions.map((t) => t.quote);
      for (const b of row.balances) {
        // 「余额：1000 → 800」会被 balance 正则再命中一次，跳过落在 transition 句里的点
        if (transitionQuotes.some((q) => q.includes(b.quote))) continue;
        const value = b.values.at(-1)!;
        if (value === expected) continue;
        const expanded = expandFind(content, b.quote, value, expected);
        if (!expanded) continue;
        edits.push({
          chapter,
          metric,
          kind: "balance",
          find: expanded.find,
          replace: expanded.replace,
          from: value,
          to: expected,
        });
      }
      break;
    }
  }
  return edits;
}

export interface ArithmeticRepairResult {
  edits: ArithmeticEdit[];
  result: ApplyPatchesResult | null;
}

export function applyArithmeticRepair(projectId: string, chapterIdx: number, db: Db): ArithmeticRepairResult {
  const edits = planArithmeticRepair(projectId, chapterIdx, db);
  if (!edits.length) return { edits, result: null };
  const result = applyPatches(
    projectId,
    edits.map((e) => ({ chapter: e.chapter, find: e.find, replace: e.replace })),
    db,
    { note: `结算算术对平（第 ${chapterIdx} 章）` },
  );
  return { edits, result };
}
