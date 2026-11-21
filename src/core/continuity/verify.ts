import crypto from "node:crypto";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import type { AuditIssue } from "../audit/audit.ts";
import { collectBalancePoints, type BalancePoint } from "../audit/ledgerChain.ts";
import { verifyArithmetic } from "./arithmetic.ts";
import { auditFacts } from "./factAudit.ts";
import { auditTimeSkips } from "./timeAudit.ts";

/**
 * L1：确定性事实层。
 *
 * 只做程序能判定的事——数字前后矛盾、倒计时倒走、物品已经毁掉却再次使用、
 * 阶位回退、地点瞬移。这类问题不交给模型「发现」，因此没有检测随机性，
 * 同一个事实键（kind + 指标/物品 + 章节）每轮都会得到同一个 id。
 */

export interface RuleScanOptions {
  from?: number;
  to?: number;
}

interface ChapterRow {
  chapter_idx: number;
  content: string;
}

interface StateRow {
  chapter_idx: number;
  state_json: string;
}

const NON_NEGATIVE = ["积分", "寿命", "融合度", "清醒度", "意识稳定性", "完整度", "污染率"];
const METRICS = ["积分", "寿命", "融合度", "清醒度", "意识稳定性", "完整度", "污染率", "倒计时"];
const PERCENT_METRICS = ["融合度", "清醒度", "意识稳定性", "完整度", "污染率"];

function orderedValues(list: BalancePoint[]): number[] {
  return list
    .map((p) => (p.kind === "transition" ? p.values[p.values.length - 1] : p.values[0]))
    .filter((v): v is number => v != null);
}

function isMonotonic(values: number[]): boolean {
  let up = true;
  let down = true;
  for (let i = 1; i < values.length; i++) {
    if (values[i]! < values[i - 1]!) up = false;
    if (values[i]! > values[i - 1]!) down = false;
  }
  return up || down;
}
const RESET_RE = /重置|重新计时|刷新|新的倒计时|重新开始计时|恢复计时/;
const RANK_RE = /突破|晋升|进阶|升至|升为|跌落|降级|掉到|掉回|封为|成为|晋级/;
const MOVE_RE = /传送|抵达|来到|赶到|进入|前往|回到|走出|离开|飞去|瞬移|赶到|动身/;
const REACQUIRE_RE = /拿回|找回|捡回|修复|重铸|归还|还回|再造|另一[把枚件]|重新获得|失而复得/;
// “负数/透支”在本书里可能是作者明写的欠债机制（如“积分为负值，进入休眠模式”“记账”），
// 有这类说明时不算硬伤；否则才报负数错误。
const DEBT_RE = /负值|负数|透支|欠债|欠款|负债|赊账|记账|记在.{0,6}账|信用分|休眠模式|饥饿模式|倒欠/;
// 两个余额之间只要写了收支/涨跌过程，就不算“没有变化说明”。
const CHANGE_RE = /扣除|扣掉|划扣|消耗|支付|花费|用掉|烧掉|兑换|透支|奖励|获得|到账|返还|结算|补发|赚取|提升|恢复|上调|回调|上涨|增加|降至|下降|跌至|掉到|变为|改成/;

/** 该章是否明写了欠债/透支机制（一旦建立，章内负数都算作者设定） */
export function hasDebtExplanation(text: string, _quote: string): boolean {
  return DEBT_RE.test(text);
}

function issue(params: {
  kind: string;
  key: string;
  chapters: number[];
  severity: "error" | "warn" | "info";
  description: string;
  suggestion: string;
  evidence: { chapter: number; quote: string }[];
}): AuditIssue {
  const chapters = [...new Set(params.chapters)].sort((a, b) => a - b);
  const key = `${params.kind}|${params.key}|${chapters.join(",")}`;
  const id = `rule-${crypto.createHash("sha1").update(key).digest("hex").slice(0, 16)}`;
  return {
    severity: params.severity,
    type: params.kind === "item" ? "物品" : params.kind === "countdown" ? "时间线" : params.kind === "rank" ? "能力" : params.kind === "location" ? "设定" : "数值",
    chapters,
    description: params.description,
    suggestion: params.suggestion,
    source: "rule",
    evidence: params.evidence.map((e) => ({ chapter: e.chapter, quote: e.quote.slice(0, 200) })),
    fingerprint: key,
    id,
    evidenceComplete: true,
  } as AuditIssue;
}

function closingByChapter(points: BalancePoint[]): Map<number, { value: number; quote: string }> {
  const map = new Map<number, { value: number; quote: string }>();
  for (const p of points) {
    if (p.kind === "delta") continue;
    const value = p.kind === "transition" ? p.values[p.values.length - 1] : p.values[0];
    if (value == null || !Number.isFinite(value)) continue;
    map.set(p.chapter, { value, quote: p.quote });
  }
  return map;
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(rest)}` : `${m}:${pad(rest)}`;
}

/** 扫描规则层问题：全书或指定章节区间 */
export function verifyContinuity(projectId: string, db: Db = ensureMigrated(), opts: RuleScanOptions = {}): AuditIssue[] {
  const from = opts.from ?? 1;
  const to = opts.to ?? 99999;
  const rows = db
    .prepare(`SELECT chapter_idx, content FROM chapter WHERE project_id = ? AND word_count > 300 AND chapter_idx BETWEEN ? AND ? ORDER BY chapter_idx`)
    .all(projectId, from, to) as unknown as ChapterRow[];
  if (!rows.length) return [];
  const text = new Map(rows.map((r) => [r.chapter_idx, r.content]));
  const chapters = rows.map((r) => r.chapter_idx);
  const out: AuditIssue[] = [];

  // 负数是否已被「欠债机制」解释过：同章或此前 12 章里出现过透支/负债说明，
  // 且中途没有结清；一旦建立，后续章节沿用负债状态不算硬伤。
  const SETTLE_RE = /结清|还清|债务已清|债务解除|补足欠款/;
  const debtCache = new Map<number, boolean>();
  const explainedDebt = (ch: number): boolean => {
    const cached = debtCache.get(ch);
    if (cached != null) return cached;
    let result = false;
    for (let k = ch; k >= Math.max(1, ch - 12); k--) {
      const body =
        text.get(k) ??
        ((db.prepare("SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?").get(projectId, k) as
          | { content?: string }
          | undefined)?.content ?? "");
      if (!body) continue;
      if (DEBT_RE.test(body)) {
        result = true;
        break;
      }
      if (k < ch && SETTLE_RE.test(body)) break;
    }
    debtCache.set(ch, result);
    return result;
  };

  // 1) 数值/倒计时
  for (const metric of METRICS) {
    const points = collectBalancePoints(projectId, metric, db).filter((p) => p.chapter >= from && p.chapter <= to);
    if (!points.length) continue;

    // 1a 负数
    if (NON_NEGATIVE.includes(metric)) {
      for (const p of points) {
        if (p.kind === "delta") continue;
        const bad = p.values.filter((v) => v < 0);
        if (!bad.length) continue;
        if (explainedDebt(p.chapter)) continue;
        out.push(
          issue({
            kind: "number",
            key: `${metric}:negative`,
            chapters: [p.chapter],
            severity: "error",
            description: `${metric}出现负数（${bad.join(" / ")}），正文没有负债机制说明。`,
            suggestion: `把第 ${p.chapter} 章的 ${metric}改回一个非负且与前后一致的数。`,
            evidence: [{ chapter: p.chapter, quote: p.quote }],
          }),
        );
      }
    }

    // 1b 同章余额前后不一致
    const byChapter = new Map<number, BalancePoint[]>();
    for (const p of points) {
      if (p.kind === "delta") continue;
      const list = byChapter.get(p.chapter) ?? [];
      list.push(p);
      byChapter.set(p.chapter, list);
    }
    for (const [ch, list] of byChapter) {
      if (list.length < 2) continue;
      const hasTransition = list.some((p) => p.kind === "transition");
      const vals = [...new Set(list.map((p) => (p.kind === "transition" ? p.values[p.values.length - 1] : p.values[0])).filter((v): v is number => v != null))];
      if (hasTransition || vals.length < 2) continue;
      // 倒计时在同一章内自然递减；百分比类会随场景起伏（被抽干、被灌注、短暂回升），
      // 同章「不一致」多数是正常叙事，只有余额类（积分/寿命）才算硬伤。
      if (metric === "倒计时" || PERCENT_METRICS.includes(metric)) continue;
      const body = text.get(ch) ?? "";
      const ordered = [...list]
        .map((p) => ({ p, i: body.indexOf(p.quote) }))
        .sort((a, b) => a.i - b.i);
      let unexplained = false;
      for (let k = 1; k < ordered.length; k++) {
        const a = ordered[k - 1]!;
        const b = ordered[k]!;
        const between = body.slice(a.i + a.p.quote.length, b.i);
        if (!CHANGE_RE.test(between)) {
          unexplained = true;
          break;
        }
      }
      if (!unexplained) continue;
      out.push(
        issue({
          kind: metric === "倒计时" ? "countdown" : "number",
          key: `${metric}:same-chapter`,
          chapters: [ch],
          severity: "error",
          description: `同一章内 ${metric}出现 ${vals.map((v) => (metric === "倒计时" ? formatClock(v) : v)).join(" / ")} 两个值，中间没有写明变化过程。`,
          suggestion: `统一第 ${ch} 章的 ${metric}，并补一句变化原因。`,
          evidence: list.slice(0, 2).map((p) => ({ chapter: ch, quote: p.quote })),
        }),
      );
    }

    // 1c 倒计时只能减少
    if (metric === "倒计时") {
      const closing = closingByChapter(points);
      const seq = chapters.filter((c) => closing.has(c));
      for (let i = 1; i < seq.length; i++) {
        const prev = closing.get(seq[i - 1]!)!;
        const cur = closing.get(seq[i]!)!;
        if (cur.value <= prev.value + 60) continue;
        if (RESET_RE.test(text.get(seq[i]!) ?? "")) continue;
        out.push(
          issue({
            kind: "countdown",
            key: "countdown:increase",
            chapters: [seq[i - 1]!, seq[i]!],
            severity: "error",
            description: `倒计时从第 ${seq[i - 1]} 章的 ${formatClock(prev.value)} 增加到第 ${seq[i]} 章的 ${formatClock(cur.value)}，且没有重置说明。`,
            suggestion: "倒计时只能减少；如需重置，请在正文写明确原因。",
            evidence: [
              { chapter: seq[i - 1]!, quote: prev.quote },
              { chapter: seq[i]!, quote: cur.quote },
            ],
          }),
        );
      }
    }

    // 1d 大额跳变且正文没有增减句
    if (metric === "积分" || metric === "寿命") {
      const closing = closingByChapter(points);
      const seq = chapters.filter((c) => closing.has(c));
      for (let i = 1; i < seq.length; i++) {
        const prev = closing.get(seq[i - 1]!)!;
        const cur = closing.get(seq[i]!)!;
        const jump = Math.abs(cur.value - prev.value);
        if (jump < 100_000) continue;
        const hasDelta = points.some((p) => p.chapter === seq[i] && p.kind === "delta");
        if (hasDelta) continue;
        out.push(
          issue({
            kind: "number",
            key: `${metric}:jump`,
            chapters: [seq[i - 1]!, seq[i]!],
            severity: "warn",
            description: `${metric}从第 ${seq[i - 1]} 章的 ${prev.value.toLocaleString()} 跳到第 ${seq[i]} 章的 ${cur.value.toLocaleString()}，正文没有相应的收支说明。`,
            suggestion: "补写收支过程，或把余额改成与上一章衔接的数。",
            evidence: [
              { chapter: seq[i - 1]!, quote: prev.quote },
              { chapter: seq[i]!, quote: cur.quote },
            ],
          }),
        );
      }
    }
  }

  // 2) 状态卡：物品/阶位/地点
  const stateRows = db
    .prepare(`SELECT chapter_idx, state_json FROM chapter_state WHERE project_id = ? AND chapter_idx BETWEEN ? AND ? ORDER BY chapter_idx`)
    .all(projectId, from, to) as unknown as StateRow[];
  const states = stateRows
    .map((r) => {
      try {
        return { chapter: r.chapter_idx, data: JSON.parse(r.state_json) as Record<string, unknown> };
      } catch {
        return null;
      }
    })
    .filter((x): x is { chapter: number; data: Record<string, unknown> } => x !== null);

  // 2a 物品：已失去/已用掉/已毁，之后再次「持有」
  const itemTimeline = new Map<string, { chapter: number; status: string }[]>();
  for (const s of states) {
    const items = Array.isArray(s.data.items) ? (s.data.items as { name?: string; status?: string }[]) : [];
    for (const it of items) {
      const name = (it.name ?? "").trim();
      if (!name) continue;
      const list = itemTimeline.get(name) ?? [];
      list.push({ chapter: s.chapter, status: (it.status ?? "").trim() });
      itemTimeline.set(name, list);
    }
  }
  for (const [name, list] of itemTimeline) {
    let deadAt = -1;
    for (const e of [...list].sort((a, b) => a.chapter - b.chapter)) {
      if (["lost", "used", "destroyed"].includes(e.status)) deadAt = e.chapter;
      if (deadAt >= 0 && e.chapter > deadAt && e.status === "held") {
        if (REACQUIRE_RE.test(text.get(e.chapter) ?? "")) {
          deadAt = -1;
          continue;
        }
        out.push(
          issue({
            kind: "item",
            key: `item:${name}`,
            chapters: [deadAt, e.chapter],
            severity: "error",
            description: `物品「${name}」在第 ${deadAt} 章已${list.find((x) => x.chapter === deadAt)?.status === "destroyed" ? "毁坏" : "失去/用掉"}，第 ${e.chapter} 章又处于持有状态。`,
            suggestion: `在第 ${e.chapter} 章补写重新获得「${name}」的过程，或改回它已不存在的写法。`,
            evidence: [{ chapter: e.chapter, quote: (text.get(e.chapter) ?? "").slice(0, 80) }],
          }),
        );
        break;
      }
    }
  }

  // 2b 阶位回退
  const rankSeq = states.filter((s) => typeof s.data.rank === "string" && (s.data.rank as string).trim());
  for (let i = 1; i < rankSeq.length; i++) {
    const prev = (rankSeq[i - 1]!.data.rank as string).trim();
    const cur = (rankSeq[i]!.data.rank as string).trim();
    if (prev === cur) continue;
    if (RANK_RE.test(text.get(rankSeq[i]!.chapter) ?? "")) continue;
    out.push(
      issue({
        kind: "rank",
        key: "rank:change",
        chapters: [rankSeq[i - 1]!.chapter, rankSeq[i]!.chapter],
        severity: "info",
        description: `阶位从「${prev}」变成「${cur}」，但没有突破/降级的过程。`,
        suggestion: "补写阶位变化的原因，或改成与前文一致。",
        evidence: [{ chapter: rankSeq[i]!.chapter, quote: (text.get(rankSeq[i]!.chapter) ?? "").slice(0, 80) }],
      }),
    );
  }

  // 2c 地点瞬移
  const locSeq = states.filter((s) => typeof s.data.location === "string" && (s.data.location as string).trim());
  for (let i = 1; i < locSeq.length; i++) {
    const prev = (locSeq[i - 1]!.data.location as string).trim();
    const cur = (locSeq[i]!.data.location as string).trim();
    if (prev === cur || prev.includes(cur) || cur.includes(prev)) continue;
    if (MOVE_RE.test((text.get(locSeq[i]!.chapter) ?? "").slice(0, 1500))) continue;
    out.push(
      issue({
        kind: "location",
        key: "location:jump",
        chapters: [locSeq[i - 1]!.chapter, locSeq[i]!.chapter],
        severity: "info",
        description: `地点从「${prev}」直接变成「${cur}」，没有移动/传送过程。`,
        suggestion: "补一句移动过程，或保持原地点。",
        evidence: [{ chapter: locSeq[i]!.chapter, quote: (text.get(locSeq[i]!.chapter) ?? "").slice(0, 80) }],
      }),
    );
  }

  // 3) 数值算术：上章余额 + 本章收支 = 本章余额
  try {
    out.push(...verifyArithmetic(projectId, db, { from, to }));
  } catch {
    /* 算术核对失败不影响其他规则 */
  }

  // 4) 事实账本：物品状态机 / 任务重复完成 / 人物别名冲突
  try {
    out.push(...auditFacts(projectId, db, { from, to }));
  } catch {
    /* 事实核对失败不影响其他规则 */
  }

  // 5) 时间说法 vs 倒计时（只报 warn）
  try {
    out.push(...auditTimeSkips(projectId, db, { from, to }));
  } catch {
    /* 时间核对失败不影响其他规则 */
  }

  // 去重（同 key 只留一条）
  const seen = new Set<string>();
  return out.filter((i) => {
    const key = i.fingerprint ?? i.id ?? i.description;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 把规则层问题合并进检测报告（按章节+类型去重），返回新报告 */
export function mergeRuleIssues<T extends { issues: AuditIssue[]; summary: { errors: number; warnings: number; infos: number } }>(report: T, rules: AuditIssue[]): T {
  // 去重键必须带事实：同章同类型但数字/实体不同的两条问题不能互相吞掉
  const keyOf = (i: AuditIssue) =>
    `${i.type}|${[...i.chapters].sort((a, b) => a - b).join(",")}|${(i.description.match(/\d[\d,]*/g) ?? []).slice(0, 4).join(",")}`;
  const existing = new Set(report.issues.map(keyOf));
  const fresh = rules.filter((r) => !existing.has(keyOf(r)));
  if (!fresh.length) return report;
  const issues = [...report.issues, ...fresh].sort((a, b) => (a.chapters[0] ?? 0) - (b.chapters[0] ?? 0));
  const summary = {
    errors: issues.filter((i) => i.severity === "error").length,
    warnings: issues.filter((i) => i.severity === "warn").length,
    infos: issues.filter((i) => i.severity === "info").length,
  };
  return { ...report, issues, summary };
}
