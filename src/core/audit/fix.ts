import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { reviseChapter } from "../chapters/revise.ts";
import { summarizeChapter } from "../chapters/summary.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { now, ulid } from "../util/id.ts";
import { countCjk } from "../quality/metrics.ts";
import { renderStateBlock } from "../state/state.ts";
import {
  auditIssueOrder,
  auditIssueSchema,
  chapterExcerpt,
  diffAuditIssues,
  getAuditReport,
  groundAuditIssues,
  issueEvidenceStillValid,
  sameAuditIssue,
  saveAuditReport,
  type AuditIssue,
  type AuditReport,
} from "./audit.ts";
import {
  applyPatches,
  evidenceIntroducedByPatch,
  proposePatches,
  restoreChapters,
  type ApplyPatchesResult,
} from "./patch.ts";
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

export type FixStatus = "done" | "failed" | "skipped" | "needsRewrite";

export interface FixResult {
  fixed: FixedChapter[];
  /** 本次解决数 */
  done: number;
  /** 补丁已写入但复检未通过 */
  failed: number;
  /** 原文已变化或无需修改 */
  skipped: number;
  /** 需要整章重写，未自动修改 */
  needsRewrite: number;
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

/**
 * 跨章太多、或标题就指向结构问题（重复叙事/顺序/视角）的，最小补丁修不干净，
 * 直接转「整章重写」由用户确认，避免自动改出一堆新问题。
 */
export function needsFullRewrite(issue: AuditIssue): boolean {
  if (issue.chapters.length > 3) return true;
  return /(结构|顺序|重复|倒叙|视角|支线|剧情逻辑)/.test(`${issue.type}${issue.description.slice(0, 40)}`);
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
  const stateText = renderStateBlock(projectId, target, db);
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
    stateText ? `\n【当前状态基线（状态卡抽取，数值/物品以这里为准）】\n${stateText}` : "",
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

interface QueueItem {
  index: number;
  label: string;
  status: FixStatus | "pending" | "running";
  note?: string;
}

function replaceIssue(issues: AuditIssue[], target: AuditIssue, next: AuditIssue[]): AuditIssue[] {
  return [...issues.filter((it) => !sameAuditIssue(target, it)), ...next];
}

function finalizeReport(
  report: AuditReport,
  issues: AuditIssue[],
  unverifiedDelta = 0,
): AuditReport {
  const sorted = [...issues].sort(auditIssueOrder);
  return {
    ...report,
    createdAt: now(),
    issues: sorted,
    summary: {
      errors: sorted.filter((i) => i.severity === "error").length,
      warnings: sorted.filter((i) => i.severity === "warn").length,
      infos: sorted.filter((i) => i.severity === "info").length,
    },
    stats: {
      ...report.stats,
      unverified: Math.max(0, (report.stats.unverified ?? 0) + unverifiedDelta),
    },
    diff: diffAuditIssues(report.issues, sorted),
  };
}

function snapshotsToFixed(projectId: string, res: ApplyPatchesResult, issueCount: number, db: Db): FixedChapter[] {
  const out: FixedChapter[] = [];
  for (const [chapterIdx, snap] of res.before) {
    const row = db
      .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapterIdx) as unknown as { content: string } | undefined;
    out.push({
      chapterIdx,
      beforeWordCount: snap.wordCount,
      wordCount: row?.content ? countCjk(row.content) : snap.wordCount,
      issueCount,
    });
  }
  return out.sort((a, b) => a.chapterIdx - b.chapterIdx);
}

/**
 * 一键修复：逐条走「模型出最小补丁 → 程序校验替换 → 单条验证」。
 * 不再整章重写、不再自动全书复检：每条问题独立收敛，失败只影响自己。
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

  const queue: QueueItem[] = selected.map(({ issue, index }) => ({
    index,
    label: `[${issue.type}] 第${issue.chapters.join("、")}章 ${issue.description.slice(0, 26)}`,
    status: "pending",
  }));
  const queuePos = new Map(selected.map(({ index }, i) => [index, i]));
  let doneCount = 0;
  const publish = (message: string) => {
    ctx.setProgress({
      message,
      done: doneCount,
      total: selected.length,
      fixQueue: queue.map((q) => ({ ...q })),
    });
  };

  let issues = [...report.issues];
  const fixed: FixedChapter[] = [];
  let done = 0;
  let failed = 0;
  let skipped = 0;
  let needsRewrite = 0;
  // 验证失败时丢掉的 rawLLM 条目计入 unverified，保持统计口径
  let unverifiedDelta = 0;

  publish(`准备修复 ${selected.length} 条问题…`);

  for (const { issue, index } of selected) {
    if (ctx.signal.aborted) throw new Error("已停止");
    const qp = queuePos.get(index)!;
    const label = queue[qp].label;

    // 之前的问题可能已经改动了同一章：原文变了就不再用过期证据去改
    if (!issueEvidenceStillValid(projectId, issue, db)) {
      queue[qp].status = "skipped";
      queue[qp].note = "原文已变化，跳过";
      skipped += 1;
      doneCount += 1;
      publish(`跳过（原文已变化）：${label}`);
      continue;
    }

    if (needsFullRewrite(issue)) {
      queue[qp].status = "needsRewrite";
      queue[qp].note = "跨章过多，建议整章重写";
      needsRewrite += 1;
      doneCount += 1;
      publish(`转人工重写：${label}`);
      continue;
    }

    queue[qp].status = "running";
    publish(`正在定点修复（${doneCount + 1}/${selected.length}）：${label}`);

    let res: ApplyPatchesResult | null = null;
    try {
      let proposal = await proposePatches(projectId, issue, db, { signal: ctx.signal });
      if (proposal.patches.length === 0 && !ctx.signal.aborted) {
        // 一次反馈重试：把「没有可改片段」当成一种反馈
        proposal = await proposePatches(projectId, issue, db, {
          signal: ctx.signal,
          feedback: proposal.note || "上次没有给出补丁；如果确实只需改数字/称呼，请给出最小替换。",
        });
      }
      if (proposal.patches.length === 0) {
        queue[qp].status = "needsRewrite";
        queue[qp].note = proposal.note?.slice(0, 100) || "模型未给出可用的最小补丁";
        needsRewrite += 1;
        doneCount += 1;
        publish(`转人工重写：${label}`);
        continue;
      }

      res = applyPatches(projectId, proposal.patches, db);
      if (res.applied.length === 0) {
        const why = res.rejected.map((r) => `第${r.chapter}章 ${r.reason}`).join("；");
        const retry = await proposePatches(projectId, issue, db, { signal: ctx.signal, feedback: why });
        if (retry.patches.length) res = applyPatches(projectId, retry.patches, db);
      }
      if (res.applied.length === 0) {
        queue[qp].status = "needsRewrite";
        queue[qp].note = `定点替换定位失败：${res.rejected.map((r) => r.reason).slice(0, 2).join("；")}`;
        needsRewrite += 1;
        doneCount += 1;
        publish(`定位失败，转人工：${label}`);
        continue;
      }

      const target = Math.max(...res.applied.map((p) => p.chapter));
      const verdict = await verifySingleIssue(projectId, issue, target, db, ctx.signal);
      if (verdict.newIssues.some((n) => evidenceIntroducedByPatch(res!, n))) {
        restoreChapters(projectId, res, db);
        queue[qp].status = "failed";
        queue[qp].note = "补丁引入新矛盾，已回滚";
        failed += 1;
        doneCount += 1;
        publish(`已回滚：${label}`);
        continue;
      }

      if (verdict.resolved) {
        issues = replaceIssue(issues, issue, verdict.newIssues);
        fixed.push(...snapshotsToFixed(projectId, res, 1, db));
        for (const p of res.applied) {
          await summarizeChapter(projectId, p.chapter, db).catch(() => null);
        }
        queue[qp].status = "done";
        queue[qp].note = verdict.note?.slice(0, 100) || "已验证矛盾解决";
        done += 1;
      } else {
        // 复检没通过就把补丁撤掉：留着会让证据失效，问题既没修好也无法再被检测到
        restoreChapters(projectId, res, db);
        queue[qp].status = "failed";
        queue[qp].note = `补丁已回滚：复检未通过${verdict.note ? `：${verdict.note}` : ""}`.slice(0, 140);
        failed += 1;
      }
      saveAuditReport(projectId, finalizeReport(report, issues), db);
    } catch (e) {
      if (ctx.signal.aborted) throw new Error("已停止");
      if (res && res.applied.length) restoreChapters(projectId, res, db);
      queue[qp].status = "failed";
      queue[qp].note = (e as Error).message.slice(0, 100);
      failed += 1;
    }

    doneCount += 1;
    publish(`${label} → ${queue[qp].status}`);
  }

  if (ctx.signal.aborted) throw new Error("已停止");

  const finalReport = finalizeReport(report, issues, unverifiedDelta);
  saveAuditReport(projectId, finalReport, db);
  publish(`修复完成：解决 ${done}，仍存在 ${failed}，跳过 ${skipped}，转人工 ${needsRewrite}`);

  return {
    fixed,
    done,
    failed,
    skipped,
    needsRewrite,
    report: finalReport,
  };
}

/**
 * 整章重写（人工确认后调用）：用于跨章结构问题，走 reviseChapter + 单条验证。
 */
export async function rewriteAuditIssue(
  projectId: string,
  issueIndex: number,
  ctx: FixContext,
  db: Db = ensureMigrated(),
): Promise<{ resolved: boolean; note?: string; report: AuditReport }> {
  const report = getAuditReport(projectId, db);
  if (!report) throw new Error("还没有检测报告");
  const issue = report.issues[issueIndex];
  if (!issue) throw new Error("问题不存在，请刷新页面");
  if (!isFixable(issue)) throw new Error("这条问题没有原文依据，不能自动重写");

  const target = Math.max(...issue.chapters);
  ctx.setProgress({ message: `正在整章重写第 ${target} 章…`, done: 0, total: 1 });
  const r = await reviseChapter(
    projectId,
    target,
    { instruction: buildInstruction([issue], target, projectId, db), signal: ctx.signal, temperature: 0.25 },
    db,
  );
  await summarizeChapter(projectId, target, db).catch(() => null);
  const verdict = await verifySingleIssue(projectId, issue, target, db, ctx.signal);

  const next = finalizeReport(report, replaceIssue(report.issues, issue, verdict.newIssues));
  saveAuditReport(projectId, next, db);
  ctx.setProgress({
    message: verdict.resolved
      ? `第 ${target} 章重写完成（${r.beforeWordCount} → ${r.wordCount} 字）`
      : `第 ${target} 章已重写，但复检仍未通过`,
    done: 1,
    total: 1,
  });
  return { resolved: verdict.resolved, note: verdict.note, report: next };
}
