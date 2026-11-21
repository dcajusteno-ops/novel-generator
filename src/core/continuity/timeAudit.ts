import type { Db } from "../db/driver.ts";
import { collectBalancePoints } from "../audit/ledgerChain.ts";
import type { AuditIssue } from "../audit/audit.ts";
import { createHash } from "node:crypto";

const shortHash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);

/**
 * 时间说法 vs 倒计时的宽松核对：
 * 正文里写了「次日 / 三日后 / 半个时辰后」，但本章倒计时只走了几分钟（或反过来），
 * 说明两种时间口径打架。阈值放得很宽（3 倍），只报 warn，避免把修辞当矛盾。
 */
export interface TimeSkip {
  phrase: string;
  seconds: number;
}

const CN_NUM: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function n(raw: string): number {
  if (/^\d+$/.test(raw)) return Number(raw);
  return CN_NUM[raw] ?? 1;
}

export function parseTimeSkips(text: string): TimeSkip[] {
  const out: TimeSkip[] = [];
  const push = (phrase: string, seconds: number) => {
    if (!out.some((t) => t.phrase === phrase)) out.push({ phrase, seconds });
  };
  if (/次日|第二天|翌日|隔天/.test(text)) push("次日", 86400);
  for (const m of text.matchAll(/(\d+|[一两二三四五六七八九十])天(?:之后|以后|后)/g)) {
    push(m[0], n(m[1]!) * 86400);
  }
  for (const m of text.matchAll(/(\d+|[一两二三四五六七八九十])日(?:之后|以后|后)/g)) {
    push(m[0], n(m[1]!) * 86400);
  }
  for (const m of text.matchAll(/(半|[一两二三])个?时辰(?:之后|以后|后)?/g)) {
    push(m[0], (m[1] === "半" ? 0.5 : n(m[1]!)) * 7200);
  }
  for (const m of text.matchAll(/(\d+|[一两二三])个?小时(?:之后|以后|后)/g)) {
    push(m[0], n(m[1]!) * 3600);
  }
  if (/一炷香/.test(text)) push("一炷香", 1800);
  if (/一盏茶/.test(text)) push("一盏茶", 600);
  return out;
}

const RESET_RE = /重置|刷新|重新计时|重设倒计时|倒计时归零后重来/;

export function auditTimeSkips(projectId: string, db: Db, opts: { from?: number; to?: number } = {}): AuditIssue[] {
  const from = opts.from ?? 1;
  const to = opts.to ?? 99999;
  const points = collectBalancePoints(projectId, "倒计时", db).filter((p) => p.chapter >= from && p.chapter <= to);
  if (!points.length) return [];
  const byChapter = new Map<number, typeof points>();
  for (const p of points) {
    if (p.kind === "delta") continue;
    const list = byChapter.get(p.chapter) ?? [];
    list.push(p);
    byChapter.set(p.chapter, list);
  }
  const out: AuditIssue[] = [];
  // 每章最后一个倒计时读数：时间跳跃通常发生在两章之间，跨章比较才有意义
  const closing = new Map<number, number>();
  for (const p of points) {
    if (p.kind === "delta" || !p.values.length) continue;
    closing.set(p.chapter, p.values[p.values.length - 1]!);
  }
  const ordered = [...closing.keys()].sort((a, b) => a - b);
  const prevClosing = new Map<number, number>();
  for (let i = 1; i < ordered.length; i++) prevClosing.set(ordered[i]!, closing.get(ordered[i - 1]!)!);

  for (const [chapter, list] of byChapter) {
    const row = db
      .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapter) as { content: string } | undefined;
    const text = row?.content ?? "";
    if (!text) continue;
    const skips = parseTimeSkips(text);
    if (!skips.length) continue;
    if (RESET_RE.test(text)) continue;

    const cur = closing.get(chapter);
    const prev = prevClosing.get(chapter);
    // 跨章差值优先；没有上一章时退回本章内首尾差
    let delta = 0;
    if (prev != null && cur != null && prev > cur) delta = prev - cur;
    if (!delta) {
      const values: number[] = [];
      for (const p of list) {
        if (p.values.length) values.push(p.values[0]!, p.values[p.values.length - 1]!);
      }
      if (values.length >= 2) {
        const d = values[0]! - values[values.length - 1]!;
        if (d > 0) delta = d;
      }
    }
    if (delta <= 0) continue;

    // 取最显著的一次时间跳跃来比；只在不一致到 3 倍以上时才提示
    const biggest = skips.reduce((a, b) => (b.seconds > a.seconds ? b : a));
    const ratio = biggest.seconds / delta;
    if (ratio <= 3 && ratio >= 1 / 3) continue;
    const fmt = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} 小时` : `${Math.max(1, Math.round(s / 60))} 分钟`);
    out.push({
      id: `time-${shortHash(`${chapter}|${biggest.phrase}|${Math.round(delta)}`)}`,
      fingerprint: `时间线|${chapter}|${biggest.phrase}|${Math.round(delta)}`,
      type: "时间线",
      severity: "warn",
      chapters: [chapter],
      description: `第 ${chapter} 章写「${biggest.phrase}」（约 ${fmt(biggest.seconds)}），但本章倒计时只变化了 ${fmt(delta)}，两种时间口径不一致。`,
      suggestion: "统一时间口径：要么改「次日/几日后」这类说法，要么让倒计时按同样幅度推进。",
      source: "rule",
      evidence: [{ chapter, quote: biggest.phrase }],
    });
  }
  return out;
}
