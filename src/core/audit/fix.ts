import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { reviseChapter } from "../chapters/revise.ts";
import { summarizeChapter } from "../chapters/summary.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { now, ulid } from "../util/id.ts";
import {
  auditIssueSchema,
  getAuditReport,
  runAudit,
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

const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 } as const;

/** 能自动修的类型：模型审校发现的具体矛盾；结构性问题保留给人工 */
export function isFixable(issue: AuditIssue): boolean {
  return issue.source === "llm" && issue.chapters.length > 0;
}

function buildInstruction(issues: AuditIssue[], target: number): string {
  const lines = issues.map((it, i) => {
    const where = it.chapters.map((n) => `第${n}章`).join("、");
    return `${i + 1}. [${it.type}] ${where}：${it.description}${it.suggestion ? `\n   建议：${it.suggestion}` : ""}`;
  });
  return [
    "以下是全文检测发现的具体矛盾，必须在本章内修掉：",
    ...lines,
    "",
    "【修复规则】",
    `1. 本章是第 ${target} 章；以相关较早章节为既定事实，把本章改成与之连贯。`,
    "2. 只修正上述矛盾，不改变本章目标、人物关系、断章方式和整体剧情走向。",
    "3. 只改与矛盾直接相关的句子或段落，其余原文尽量逐字保留，整体保留原文 90% 以上的表述与段落顺序。",
    "4. 如果本书是快穿/副本/无限流结构，明确写出的世界切换不是矛盾，不要为了「统一世界」大改剧情。",
    "5. 不新增未登记的核心设定、人物、物品或数值；必须改动设定时，用最小改动圆回来。",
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
          `SELECT chapter_idx, l1, l2 FROM chapter_summary
            WHERE project_id = ? AND chapter_idx IN (${related.map(() => "?").join(",")})`,
        )
        .all(projectId, ...related) as unknown as { chapter_idx: number; l1: string; l2: string }[])
    : [];
  const relatedText = relatedRows
    .map((r) => `第${r.chapter_idx}章：${r.l2 || r.l1 || "（无摘要）"}`)
    .join("\n");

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
        "只输出 JSON。",
        '【输出格式】{"resolved":true,"note":"一句话说明","newIssues":[]}',
      ].join("\n"),
      user: [
        `【原问题】[${issue.type}] 涉及${issue.chapters.map((n) => `第${n}章`).join("、")}`,
        issue.description,
        issue.suggestion ? `建议：${issue.suggestion}` : "",
        relatedText ? `\n【相关章节摘要】\n${relatedText}` : "",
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

    return {
      resolved: value.resolved,
      note: value.note,
      newIssues: (value.newIssues ?? [])
        .map((it) => ({
          ...it,
          chapters: [...new Set(it.chapters)].sort((a, b) => a - b),
          source: "llm" as const,
        }))
        .filter((it) => it.chapters.length > 0),
    };
  } catch (e) {
    if (signal.aborted) throw new Error("已停止");
    return { resolved: false, note: `自动验证失败：${(e as Error).message}`, newIssues: [] };
  }
}

/**
 * 一键修复：
 * - 选中单条：只改这一条对应的章节，修完只做一次针对性验证，不重跑全书；
 * - 选中多条/全部：按章节归组逐章修订，最后用同一区间重新检测。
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
    throw new Error("这次报告里没有可自动修复的矛盾；缺章、卷结构、伏笔到期等问题需要手动处理");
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
    const issues = groups.get(idx)!;
    const memberPos = selected
      .filter((s) => Math.max(...s.issue.chapters) === idx)
      .map((s) => queuePos.get(s.index)!);
    for (const p of memberPos) queue[p].status = "running";
    publish(`正在修复第 ${idx} 章（${i + 1}/${chapterIdxs.length}）…`, i, chapterIdxs.length);

    try {
      const r = await reviseChapter(
        projectId,
        idx,
        { instruction: buildInstruction(issues, idx), signal: ctx.signal, temperature: 0.25 },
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
    const issues = [...rest, ...kept, ...added].sort(
      (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
    );
    const next: AuditReport = {
      ...report,
      createdAt: now(),
      issues,
      summary: {
        errors: issues.filter((i) => i.severity === "error").length,
        warnings: issues.filter((i) => i.severity === "warn").length,
        infos: issues.filter((i) => i.severity === "info").length,
      },
      diff: {
        resolvedCount: verdict.resolved ? 1 : 0,
        addedCount: added.length,
        retained: issues.length - added.length,
        resolved: verdict.resolved ? [single.issue] : [],
        added: added.slice(0, 20),
      },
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

  // 多条/全部：修完重新检测同一区间
  publish("修复完成，正在重新检测…", chapterIdxs.length, chapterIdxs.length);
  const fresh = await runAudit(
    projectId,
    { from: report.range.from, to: report.range.to },
    { setProgress: ctx.setProgress, signal: ctx.signal },
    db,
  );

  // 用复检结果回填每一行的状态
  for (const { issue, index } of selected) {
    const item = queue[queuePos.get(index)!];
    if (item.status === "failed") continue;
    const still = fresh.issues.some(
      (f) => f.source === "llm" && f.type === issue.type && f.chapters.some((n) => issue.chapters.includes(n)),
    );
    item.status = still ? "failed" : "done";
    item.note = still
      ? "复检仍发现同类问题"
      : fresh.stats.failedChunks
        ? "复检通过（部分分段失败）"
        : "复检通过";
  }
  publish("修复完成，已重新检测", chapterIdxs.length, chapterIdxs.length);

  return {
    fixed,
    skipped: report.issues.length - selected.length,
    report: fresh,
  };
}
