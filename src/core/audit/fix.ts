import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { reviseChapter } from "../chapters/revise.ts";
import { summarizeChapter } from "../chapters/summary.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { now, ulid } from "../util/id.ts";
import {
  auditIssueOrder,
  auditIssueSchema,
  chapterExcerpt,
  dedupeAuditIssues,
  diffAuditIssues,
  getAuditReport,
  groundAuditIssues,
  issueEvidenceStillValid,
  runAudit,
  sameAuditIssue,
  saveAuditReport,
  type AuditIssue,
  type AuditReport,
} from "./audit.ts";
import type { JobProgress } from "../jobs/runner.ts";

export interface FixContext {
  setProgress: (p: JobProgress) => void;
  signal: AbortSignal;
}

export interface FixedChapter {
  chapterIdx: number;
  beforeWordCount: number;
  wordCount: number;
  issueCount: number;
}

export interface FixResult {
  fixed: FixedChapter[];
  skipped: number;
  report: AuditReport;
}

const verifySchema = z.object({
  resolved: z.boolean(),
  note: z.string().max(240).optional(),
  newIssues: z.array(auditIssueSchema).max(3).optional(),
});

/** 能自动修的类型：模型审校发现、能落到原文、且已定位章节的矛盾；结构性问题保留给人工 */
export function isFixable(issue: AuditIssue): boolean {
  return (
    issue.source === "llm" &&
    issue.chapters.length > 0 &&
    Array.isArray(issue.evidence) &&
    issue.evidence.length > 0
  );
}

const METRIC_PATTERNS: { key: string; re: RegExp }[] = [
  { key: "积分", re: /(积分|余额|总积分)/ },
  { key: "寿命", re: /寿命/ },
  { key: "融合度", re: /融合度/ },
  { key: "清醒度", re: /清醒度/ },
  { key: "意识稳定性", re: /意识稳定/ },
  { key: "完整度", re: /完整度/ },
  { key: "污染率", re: /污染率/ },
  { key: "修正值", re: /修正值/ },
  { key: "倒计时", re: /倒计时/ },
  { key: "等级", re: /(阶位|等级)/ },
];

function detectMetric(issues: AuditIssue[]): string | null {
  for (const it of issues) {
    for (const p of METRIC_PATTERNS) if (p.re.test(it.description)) return p.key;
  }
  return null;
}

function buildInstruction(issues: AuditIssue[], target: number, projectId: string, db: Db): string {
  const lines = issues.map((it, i) => {
    const where = it.chapters.map((n) => `第${n}章`).join("、");
    const quotes = (it.evidence ?? []).map((e) => `第${e.chapter}章「${e.quote}」`).join("；");
    return `${i + 1}. [${it.type}] ${where}：${it.description}${
      quotes ? `\n   原文：${quotes}` : ""
    }${it.suggestion ? `\n   修复方案：${it.suggestion}` : ""}`;
  });

  // 把相关章节的原文一起给模型，避免它照着摘要转述去改正文
  const related = [...new Set(issues.flatMap((it) => it.chapters))]
    .filter((n) => n !== target)
    .sort((a, b) => a - b)
    .slice(0, 6);
  const relatedText = related.length
    ? (
        db
          .prepare(
            `SELECT chapter_idx, content FROM chapter
              WHERE project_id = ? AND chapter_idx IN (${related.map(() => "?").join(",")})`,
          )
          .all(projectId, ...related) as unknown as { chapter_idx: number; content: string }[]
      )
        .map((r) => `【第${r.chapter_idx}章正文节选】\n${chapterExcerpt(r.content, 700, 500)}`)
        .join("\n\n")
    : "";

  // 数值类矛盾：自动补同类指标的最早账目和最近账目，让模型有“基准”可依
  const metric = detectMetric(issues);
  const historyText = metric
    ? (() => {
        const kw = metric === "积分" ? "积分" : metric;
        const earliest = db
          .prepare(
            `SELECT chapter_idx, content FROM chapter
              WHERE project_id = ? AND chapter_idx < ? AND content LIKE ?
              ORDER BY chapter_idx ASC LIMIT 3`,
          )
          .all(projectId, target, `%${kw}%`) as unknown as {
          chapter_idx: number;
          content: string;
        }[];
        const nearest = db
          .prepare(
            `SELECT chapter_idx, content FROM chapter
              WHERE project_id = ? AND chapter_idx < ? AND content LIKE ?
              ORDER BY chapter_idx DESC LIMIT 3`,
          )
          .all(projectId, target, `%${kw}%`) as unknown as {
          chapter_idx: number;
          content: string;
        }[];
        const map = new Map<number, { chapter_idx: number; content: string }>();
        for (const r of [...earliest, ...nearest]) map.set(r.chapter_idx, r);
        return [...map.values()]
          .sort((a, b) => a.chapter_idx - b.chapter_idx)
          .map(
            (r) =>
              `【第${r.chapter_idx}章·${metric}历史】\n${chapterExcerpt(r.content, 500, 400)}`,
          )
          .join("\n\n");
      })()
    : "";

  return [
    "以下是全文检测发现的具体矛盾，必须在本章内修掉：",
    ...lines,
    relatedText ? `\n【相关章节原文（问题直接涉及）】\n${relatedText}` : "",
    historyText ? `\n【同类指标历史（自动检索，用于定基准）】\n${historyText}` : "",
    "",
    "【修复需求（通用，适用于任何小说）】",
    "1. 先判断矛盾类型，再定基准：",
    "   - 数值/资源/等级/倒计时：在同一世界/副本内，以同类指标最早明确写出的值为基线，按正文明确写出的获得/扣除/变化滚算；把后续所有与基线冲突的值统一。不要为了迁就一个明显错误的后写值而改掉正确基线；发生过明确世界/副本切换时，不要跨切换套用旧世界的数值。",
    "   - 人名/称呼/身份：以最早建立或多数一致的叫法为基准，统一后续冲突写法；不要新造名字。",
    "   - 物品/数量/状态：以最早明确状态或最后一次明确消耗为基准，统一后续冲突；已经写明残片/余韵/代价的状态延续不算矛盾，不要强行改回完好。",
    "   - 时间线：以最早明确时间/顺序为基准，修正后续冲突。",
    `2. 本次只改第 ${target} 章；但修复方案要按整条矛盾链来定，把本章改成与基准一致，而不是只跟相邻的错误值对齐。`,
    "3. 只改与矛盾直接相关的句子或段落，其余原文尽量逐字保留，整体保留原文 90% 以上的表述与段落顺序。",
    "4. 如果问题描述与相关章节原文对不上，以原文为准；如果原文已经自洽，不要硬改。",
    "5. 明确写出的世界/场景切换不是矛盾；不要为了统一世界而大改剧情。",
    "6. 不新增未登记的核心设定、人物、物品或数值；必须改动设定时，用最小改动圆回来。",
  ].join("\n");
}

/** 单条修复后只验证这一条，不重跑全书 */
async function verifySingleIssue(
  projectId: string,
  issue: AuditIssue,
  target: number,
  db: Db,
  signal: AbortSignal,
): Promise<{ resolved: boolean; note?: string; newIssues: AuditIssue[] }> {
  const ch = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, target) as unknown as { content: string } | undefined;
  if (!ch?.content) return { resolved: false, note: "修订后的章节不存在", newIssues: [] };

  const related = issue.chapters.filter((n) => n !== target);
  const relatedRows = related.length
    ? (db
        .prepare(
          `SELECT chapter_idx, content FROM chapter
            WHERE project_id = ? AND chapter_idx IN (${related.map(() => "?").join(",")})`,
        )
        .all(projectId, ...related) as unknown as { chapter_idx: number; content: string }[])
    : [];
  const relatedText = relatedRows
    .map((r) => `【第${r.chapter_idx}章正文节选】\n${chapterExcerpt(r.content, 900, 700)}`)
    .join("\n\n");

  const cfg = requireLlm(db);
  try {
    const { value } = await callJson({
      cfg,
      schema: verifySchema,
      stage: `audit.verify.${target}`,
      maxTokens: 1200,
      temperature: 0.1,
      timeoutMs: 120_000,
      repairs: 1,
      signal,
      system: [
        "你是连续性审校。用户给你一条已发现的矛盾和修订后的章节，判断这条矛盾是否已经解决。",
        "只有仍然存在明确互斥的事实时才判 resolved=false；措辞变化、详略变化不算未解决。",
        "如果修订本身引入了新的明确矛盾，可以放进 newIssues（最多 3 条）；没有就给空数组。",
        "newIssues 里的每条问题必须给 evidence 数组：chapters 里每一章各一条原文原句。",
        "只输出 JSON。",
        '【输出格式】{"resolved":true,"note":"一句话说明","newIssues":[{"severity":"warn","type":"人物","chapters":[12],"description":"具体矛盾","suggestion":"最小改法","evidence":[{"chapter":12,"quote":"原文原句"}]}]}',
      ].join("\n"),
      user: [
        `【原问题】[${issue.type}] 涉及${issue.chapters.map((n) => `第${n}章`).join("、")}`,
        issue.description,
        issue.evidence?.length
          ? `原文：${issue.evidence.map((e) => `第${e.chapter}章「${e.quote}」`).join("；")}`
          : "",
        issue.suggestion ? `建议：${issue.suggestion}` : "",
        relatedText ? `\n【相关章节正文（既定事实）】\n${relatedText}` : "",
        "",
        `【修订后的第 ${target} 章正文】`,
        ch.content.slice(0, 12000),
      ]
        .filter(Boolean)
        .join("\n"),
      onUsage: (u) => {
        db.prepare(
          `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
           VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
        ).run(ulid(), projectId, `audit.verify.${target}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
      },
    });

    const rawNew = (value.newIssues ?? [])
      .map((it) => ({
        ...it,
        chapters: [...new Set(it.chapters)].sort((a, b) => a - b),
        source: "llm" as const,
      }))
      .filter((it) => it.chapters.length > 0);
    // 新问题同样必须能在正文里找到原句，否则不写进报告
    const grounded = rawNew.length ? groundAuditIssues(projectId, rawNew, db) : { issues: [], unverified: 0 };
    return {
      resolved: value.resolved,
      note: value.note,
      newIssues: grounded.issues,
    };
  } catch (e) {
    if (signal.aborted) throw new Error("已停止");
    return { resolved: false, note: `自动验证失败：${(e as Error).message}`, newIssues: [] };
  }
}

/**
 * 一键修复：
 * - 选中单条：只改这一条对应的章节，修完只做一次针对性验证，不重跑全书；
 * - 选中多条/全部：按章节归组逐章修订，修前跳过原文已变化的条目，最后复检被改章节及向前一段范围。
 */
export async function fixAuditIssues(
  projectId: string,
  issueIndexes: number[] | undefined,
  ctx: FixContext,
  db: Db = ensureMigrated(),
): Promise<FixResult> {
  const report = getAuditReport(projectId, db);
  if (!report) throw new Error("还没有检测报告，先跑一次全文检测");

  const selected = report.issues
    .map((issue, index) => ({ issue, index }))
    .filter(({ issue, index }) => {
      if (!isFixable(issue)) return false;
      return issueIndexes?.length ? issueIndexes.includes(index) : true;
    });

  if (selected.length === 0) {
    throw new Error("这次报告里没有可自动修复的矛盾。旧报告的问题没有原文依据，请先重新检测；缺章、卷结构、伏笔到期等问题需要手动处理");
  }

  type QueueItem = {
    index: number;
    label: string;
    status: "pending" | "running" | "done" | "failed";
    note?: string;
  };
  const queue: QueueItem[] = selected.map(({ issue, index }) => ({
    index,
    label: `[${issue.type}] 第${issue.chapters.join("、")}章 ${issue.description.slice(0, 26)}`,
    status: "pending",
  }));
  const queuePos = new Map(selected.map((s, i) => [s.index, i]));
  const issuePos = new Map(selected.map((s) => [s.issue, queuePos.get(s.index)!]));
  const skipped = new Set<number>();
  const publish = (message: string, done: number, total: number) =>
    ctx.setProgress({ message, done, total, fixQueue: queue.map((q) => ({ ...q })) });

  const single = issueIndexes?.length === 1 && selected.length === 1 ? selected[0] : null;

  // 归组：同一章的问题一次性回喂模型，避免重复重写
  const groups = new Map<number, AuditIssue[]>();
  for (const { issue } of selected) {
    const target = Math.max(...issue.chapters);
    groups.set(target, [...(groups.get(target) ?? []), issue]);
  }
  const chapterIdxs = [...groups.keys()].sort((a, b) => a - b);
  publish(`准备修复 ${selected.length} 条问题…`, 0, chapterIdxs.length);

  const fixed: FixedChapter[] = [];
  for (let i = 0; i < chapterIdxs.length; i++) {
    if (ctx.signal.aborted) throw new Error("已停止");
    const idx = chapterIdxs[i];
    const allIssues = groups.get(idx)!;
    // 前序章节可能已经被改写：只保留原文仍然成立的条目，避免拿过期矛盾去改下一章
    const issues = allIssues.filter((it) => issueEvidenceStillValid(projectId, it, db));
    for (const it of allIssues) {
      if (issues.includes(it)) continue;
      const p = issuePos.get(it)!;
      queue[p].status = "done";
      queue[p].note = "原文已变化，跳过";
      skipped.add(p);
    }
    if (!issues.length) {
      publish(`第 ${idx} 章已无需修订（原文已变化）`, i + 1, chapterIdxs.length);
      continue;
    }
    const memberPos = issues.map((it) => issuePos.get(it)!);
    for (const p of memberPos) queue[p].status = "running";
    publish(`正在修复第 ${idx} 章（${i + 1}/${chapterIdxs.length}）…`, i, chapterIdxs.length);

    try {
      const r = await reviseChapter(
        projectId,
        idx,
        { instruction: buildInstruction(issues, idx, projectId, db), signal: ctx.signal, temperature: 0.25 },
        db,
      );
      // 摘要要跟着更新，否则下一次检测还会读到旧事实
      await summarizeChapter(projectId, idx, db).catch(() => null);
      fixed.push({
        chapterIdx: idx,
        beforeWordCount: r.beforeWordCount,
        wordCount: r.wordCount,
        issueCount: issues.length,
      });
      // 多条修复要等最后复检才知道是否真的解决；单条在下面验证
      if (!single) {
        for (const p of memberPos) {
          queue[p].status = "done";
          queue[p].note = "已重写，等待复检";
        }
        publish(`第 ${idx} 章修订完成（${i + 1}/${chapterIdxs.length}）`, i + 1, chapterIdxs.length);
      }
    } catch (e) {
      for (const p of memberPos) {
        queue[p].status = "failed";
        queue[p].note = (e as Error).message.slice(0, 80);
      }
      publish(`第 ${idx} 章修复失败`, i, chapterIdxs.length);
      throw e;
    }
  }

  if (ctx.signal.aborted) throw new Error("已停止");

  // 单条修复：只验证这一条，报告里就地更新，不重跑全书
  if (single && chapterIdxs.length === 1) {
    const target = chapterIdxs[0];
    const qi = queuePos.get(single.index)!;
    publish("正在验证这条问题是否已解决…", 0, 1);
    const verdict = await verifySingleIssue(projectId, single.issue, target, db, ctx.signal);

    const rest = report.issues.filter((_, i) => i !== single.index);
    const kept = verdict.resolved
      ? []
      : [
          {
            ...single.issue,
            suggestion: [single.issue.suggestion, verdict.note ? `自动验证：${verdict.note}` : ""]
              .filter(Boolean)
              .join("；"),
          },
        ];
    const added = verdict.newIssues;
    const issues = dedupeAuditIssues([...rest, ...kept, ...added]).sort(auditIssueOrder);
    const next: AuditReport = {
      ...report,
      createdAt: now(),
      issues,
      summary: {
        errors: issues.filter((i) => i.severity === "error").length,
        warnings: issues.filter((i) => i.severity === "warn").length,
        infos: issues.filter((i) => i.severity === "info").length,
      },
      diff: diffAuditIssues(report.issues, issues),
    };
    saveAuditReport(projectId, next, db);

    queue[qi].status = verdict.resolved ? "done" : "failed";
    queue[qi].note = verdict.note ?? (verdict.resolved ? "验证通过" : "仍存在");
    publish(
      verdict.resolved
        ? "单条修复完成，已验证矛盾解决"
        : `修改已保存，但自动验证仍未通过${verdict.note ? `：${verdict.note}` : ""}`,
      1,
      1,
    );
    return { fixed, skipped: report.issues.length - 1, report: next };
  }

  // 多条/全部：复检被改章节、相关章节，并向前多看一段，捕捉被推到更早章节的矛盾
  const touched = new Set<number>();
  for (const { issue } of selected) for (const n of issue.chapters) touched.add(n);
  for (const n of chapterIdxs) touched.add(n);
  const lo = Math.max(report.range.from, Math.min(...touched) - 10);
  const hi = Math.min(report.range.to, Math.max(...touched) + 3);
  const span = report.range.to - report.range.from + 1;
  const recheck =
    hi - lo + 1 >= span * 0.8
      ? { from: report.range.from, to: report.range.to }
      : { from: lo, to: hi };
  const fullRecheck = recheck.from === report.range.from && recheck.to === report.range.to;
  publish(
    fullRecheck
      ? "修复完成，正在重新检测…"
      : `修复完成，正在复检第 ${recheck.from}–${recheck.to} 章…`,
    chapterIdxs.length,
    chapterIdxs.length,
  );
  const fresh = await runAudit(
    projectId,
    { ...recheck, persist: false },
    { setProgress: ctx.setProgress, signal: ctx.signal },
    db,
  );

  // 只替换复检范围内的条目；跨出范围的旧问题保持原样，避免误删
  const rechecked = new Set<number>();
  for (let n = recheck.from; n <= recheck.to; n++) rechecked.add(n);
  const keptIssues = report.issues.filter((it) => !it.chapters.every((n) => rechecked.has(n)));
  const issues = dedupeAuditIssues([...keptIssues, ...fresh.issues]).sort(auditIssueOrder);
  const next: AuditReport = {
    ...report,
    createdAt: now(),
    issues,
    summary: {
      errors: issues.filter((i) => i.severity === "error").length,
      warnings: issues.filter((i) => i.severity === "warn").length,
      infos: issues.filter((i) => i.severity === "info").length,
    },
    stats: {
      ...report.stats,
      // 全量复检直接用新结果；局部复检保留原报告里其它区间的失败数
      failedChunks: fullRecheck
        ? (fresh.stats.failedChunks ?? 0)
        : Math.max(report.stats.failedChunks ?? 0, fresh.stats.failedChunks ?? 0),
      unverified: fresh.stats.unverified ?? 0,
      rawLlm: fresh.stats.rawLlm ?? 0,
    },
    diff: diffAuditIssues(report.issues, issues),
  };
  saveAuditReport(projectId, next, db);

  // 回填状态：只有“原文确实变了”且“复检没再发现同一条”才算本次未再检出
  for (const { issue, index } of selected) {
    const qp = queuePos.get(index)!;
    if (skipped.has(qp)) continue;
    const item = queue[qp];
    if (item.status === "failed") continue;
    const still = issues.some((f) => f.source === "llm" && sameAuditIssue(issue, f));
    const evidenceGone = !issueEvidenceStillValid(projectId, issue, db);
    if (still) {
      item.status = "failed";
      item.note = "复检仍发现同一问题";
    } else if (!evidenceGone) {
      item.status = "failed";
      item.note = "原文未改动，修订未生效";
    } else {
      item.status = "done";
      item.note = fresh.stats.failedChunks
        ? "本次复检未再检出（部分分段失败）"
        : "本次复检未再检出";
    }
  }
  publish("修复完成，已复检受影响章节", chapterIdxs.length, chapterIdxs.length);

  return {
    fixed,
    skipped: report.issues.length - selected.length,
    report: next,
  };
}
