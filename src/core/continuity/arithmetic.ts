import { createHash } from "node:crypto";
import type { Db } from "../db/driver.ts";
import { collectBalancePoints } from "../audit/ledgerChain.ts";
import type { AuditIssue } from "../audit/audit.ts";

/**
 * 数值算术核对：上章余额 + 本章明确写出的收支 = 本章余额。
 *
 * 只做程序能判定的部分：从「扣除/消耗/奖励/到账」句里取带符号的收支，
 * 与余额句对比。对不上就报一条，让结算去补写或回滚。
 */
const METRICS = ["积分", "寿命", "融合度", "清醒度", "意识稳定性", "完整度", "污染率", "修正值"];

const NEG_RE = /扣除|扣掉|扣了|消耗|支出|花费|花掉|罚|失去|损失|减去|减少/;
const POS_RE = /奖励|获得|收入|到账|返还|赚|得到|增加|入账|进账|补发|结算/;

function sign(quote: string): number {
  if (NEG_RE.test(quote)) return -1;
  if (POS_RE.test(quote)) return 1;
  return 0;
}

function fmt(v: number): string {
  return Number.isInteger(v) ? v.toLocaleString("en-US") : String(v);
}

interface PerChapter {
  balance?: { value: number; quote: string };
  transition?: { from: number; to: number; quote: string };
  deltaSum: number;
  deltas: { value: number; quote: string }[];
}

export function verifyArithmetic(projectId: string, db: Db, opts: { from?: number; to?: number } = {}): AuditIssue[] {
  const out: AuditIssue[] = [];
  const from = opts.from ?? 1;
  const to = opts.to ?? 9999;

  for (const metric of METRICS) {
    let points;
    try {
      points = collectBalancePoints(projectId, metric, db);
    } catch {
      continue;
    }
    const byChapter = new Map<number, PerChapter>();
    for (const p of points) {
      if (p.chapter < from || p.chapter > to) continue;
      if (/倒计时|剩余时间/.test(p.quote)) continue;
      const bucket = byChapter.get(p.chapter) ?? { deltaSum: 0, deltas: [] };
      if (p.kind === "balance") bucket.balance = { value: p.values[p.values.length - 1]!, quote: p.quote };
      else if (p.kind === "transition" && p.values.length >= 2) bucket.transition = { from: p.values[0]!, to: p.values[1]!, quote: p.quote };
      else if (p.kind === "delta" && p.values.length) {
        const s = sign(p.quote);
        if (s !== 0) {
          bucket.deltaSum += s * Math.abs(p.values[0]!);
          bucket.deltas.push({ value: s * Math.abs(p.values[0]!), quote: p.quote });
        }
      }
      byChapter.set(p.chapter, bucket);
    }
    const chapters = [...byChapter.keys()].sort((a, b) => a - b);
    let prev: { chapter: number; value: number; quote: string } | null = null;
    for (const ch of chapters) {
      const b = byChapter.get(ch)!;
      // transition 自带起止，直接重设基线，并核对起值是否接得上前一章
      if (b.transition) {
        if (prev && Math.abs(prev.value - b.transition.from) > 1) {
          out.push(issueFor(projectId, metric, prev, { chapter: ch, value: b.transition.from, quote: b.transition.quote }, "transition"));
        }
        // 同一章里既写了「A → B」又写了余额句 C，且 C 与 B 不符：以 transition 为准报出来
        if (b.balance && Math.abs(b.balance.value - b.transition.to) > 1) {
          const same = issueFor(
            projectId,
            metric,
            { chapter: ch, value: b.transition.to, quote: b.transition.quote },
            { chapter: ch, value: b.balance.value, quote: b.balance.quote },
            "balance",
            b.transition.to,
            0,
          );
          same.description = `${metric}：第 ${ch} 章的收支写 ${fmt(b.transition.to)}，但同一章另有余额句写 ${fmt(b.balance.value)}，两者不一致。`;
          same.suggestion = `把同一章的余额句改成 ${fmt(b.transition.to)}，或修正收支终值。`;
          out.push(same);
        }
        prev = { chapter: ch, value: b.transition.to, quote: b.transition.quote };
        continue;
      }
      if (!b.balance) continue;
      const actual = b.balance.value;
      if (prev && b.deltas.length) {
        const expected = prev.value + b.deltaSum;
        if (Math.abs(expected - actual) > 1) {
          out.push(
            issueFor(projectId, metric, prev, { chapter: ch, value: actual, quote: b.balance.quote }, "balance", expected, b.deltaSum),
          );
        }
      }
      prev = { chapter: ch, value: actual, quote: b.balance.quote };
    }
  }
  return out;
}

function issueFor(
  projectId: string,
  metric: string,
  prev: { chapter: number; value: number; quote: string },
  cur: { chapter: number; value: number; quote: string },
  kind: "transition" | "balance",
  expected?: number,
  delta = 0,
): AuditIssue {
  const id = createHash("sha1").update(`arith|${projectId}|${metric}|${prev.chapter}|${cur.chapter}|${cur.value}`).digest("hex").slice(0, 16);
  const desc =
    kind === "transition"
      ? `${metric}：第 ${cur.chapter} 章的收支从 ${fmt(cur.value)} 起算，但第 ${prev.chapter} 章余额是 ${fmt(prev.value)}。`
      : `${metric}：第 ${prev.chapter} 章余额 ${fmt(prev.value)}，本章收支 ${delta >= 0 ? "+" : ""}${fmt(delta)}，应得 ${fmt(expected ?? 0)}，正文写 ${fmt(cur.value)}。`;
  return {
    id,
    fingerprint: id,
    source: "rule",
    severity: "error",
    type: "数值算术",
    chapters: [prev.chapter, cur.chapter],
    description: desc,
    suggestion:
      kind === "transition"
        ? `把第 ${cur.chapter} 章的收支起值改成 ${fmt(prev.value)}，或修正第 ${prev.chapter} 章的余额。`
        : `统一收支或余额：改第 ${cur.chapter} 章的余额为 ${fmt(expected ?? 0)}，或把收支改成 ${fmt(cur.value - prev.value)}。`,
    evidence: [
      { chapter: prev.chapter, quote: prev.quote },
      { chapter: cur.chapter, quote: cur.quote },
    ],
  };
}
