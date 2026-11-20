import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { now, ulid } from "../util/id.ts";
import { genreContract } from "../recipes/context.ts";
import type { JobProgress } from "../jobs/runner.ts";

const issueSchema = z.object({
  severity: z.enum(["error", "warn", "info"]),
  type: z.string().min(2).max(20),
  chapters: z.array(z.number().int().min(1)).max(8),
  description: z.string().min(6).max(240),
  suggestion: z.string().max(200).optional(),
});

const batchSchema = z.object({ issues: z.array(issueSchema).max(12) });

export { issueSchema as auditIssueSchema };

export type AuditSeverity = "error" | "warn" | "info";

export interface AuditIssue {
  severity: AuditSeverity;
  type: string;
  chapters: number[];
  description: string;
  suggestion?: string;
  source: "local" | "llm";
}

export interface AuditReport {
  createdAt: number;
  range: { from: number; to: number };
  stats: { chapters: number; words: number; outlines: number; summaries: number; failedChunks?: number };
  summary: { errors: number; warnings: number; infos: number };
  issues: AuditIssue[];
  /** 与上一次报告相比的变化，用于解释「为什么这次问题变多了」 */
  diff?: AuditDiff | null;
}

export interface AuditDiff {
  resolvedCount: number;
  addedCount: number;
  retained: number;
  resolved: AuditIssue[];
  added: AuditIssue[];
}

export interface AuditOptions {
  from?: number;
  to?: number;
}

export interface AuditContext {
  setProgress: (p: JobProgress) => void;
  signal: AbortSignal;
}

function key(projectId: string): string {
  return `audit_report:${projectId}`;
}

export function getAuditReport(projectId: string, db: Db = ensureMigrated()): AuditReport | null {
  const row = db.prepare(`SELECT value_json FROM app_config WHERE key = ?`).get(key(projectId)) as unknown as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as AuditReport;
  } catch {
    return null;
  }
}

export function saveAuditReport(projectId: string, report: AuditReport, db: Db): void {
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key(projectId), JSON.stringify(report), report.createdAt);
}

function logUsage(db: Db, projectId: string, stage: string, u: { model: string; promptTokens: number; completionTokens: number; latencyMs: number }): void {
  db.prepare(
    `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
     VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
  ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
}

function dedupe(issues: AuditIssue[]): AuditIssue[] {
  const out: AuditIssue[] = [];
  for (const issue of issues) {
    const hit = out.find(
      (o) =>
        o.type === issue.type &&
        o.chapters.some((n) => issue.chapters.includes(n)) &&
        similarity(o.description, issue.description) >= 0.5,
    );
    if (hit) {
      if (SEVERITY_ORDER[issue.severity] < SEVERITY_ORDER[hit.severity]) hit.severity = issue.severity;
      for (const n of issue.chapters) {
        if (hit.chapters.length < 8 && !hit.chapters.includes(n)) hit.chapters.push(n);
      }
      continue;
    }
    out.push({ ...issue, chapters: [...issue.chapters] });
  }
  return out;
}

function normText(s: string): string {
  return s.replace(/[\s，。；、,:：""''（）()《》【】!?！？…—\-·]/g, "");
}

function similarity(a: string, b: string): number {
  const x = normText(a);
  const y = normText(b);
  if (x === y) return 1;
  if (x.length < 4 || y.length < 4) return 0;
  const grams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = grams(x);
  const gb = grams(y);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  return inter / (ga.size + gb.size - inter);
}

/** 同一处矛盾：类型相同、章节有交集、描述相似 */
function sameIssue(a: AuditIssue, b: AuditIssue): boolean {
  if (a.type !== b.type) return false;
  if (!a.chapters.some((n) => b.chapters.includes(n))) return false;
  return similarity(a.description, b.description) >= 0.3;
}

function diffIssues(prev: AuditIssue[], next: AuditIssue[]): AuditDiff {
  const used = new Set<number>();
  const resolved: AuditIssue[] = [];
  let retained = 0;
  for (const old of prev) {
    const idx = next.findIndex((n, i) => !used.has(i) && sameIssue(old, n));
    if (idx >= 0) {
      used.add(idx);
      retained++;
    } else {
      resolved.push(old);
    }
  }
  const added = next.filter((_, i) => !used.has(i));
  return {
    resolvedCount: resolved.length,
    addedCount: added.length,
    retained,
    resolved: resolved.slice(0, 20),
    added: added.slice(0, 20),
  };
}

const SEVERITY_ORDER: Record<AuditSeverity, number> = { error: 0, warn: 1, info: 2 };

const SYSTEM_CHUNK = [
  "你是这部小说的连续性审校。只找硬伤，不做文笔评价，不提剧情偏好。",
  "重点检查：",
  "1. 人物：姓名、身份、关系、称呼前后矛盾；已死/离场人物再次正常出场。",
  "2. 时间线：事件顺序倒置、同一天发生了互斥的事、季节/年龄倒退。",
  "3. 能力与资源：等级/功法/伤势倒退；物品已经丢失或用掉却再次出现。",
  "4. 设定：地点、势力、世界规则前后冲突；与章纲目标明显不符。",
  "5. 伏笔：明确写了却没有回收，或回收方式与埋设时矛盾。",
  "只输出 JSON，不要解释。",
  '【输出格式】{"issues":[{"severity":"error|warn|info","type":"人物|时间线|能力|物品|设定|伏笔","chapters":[12,18],"description":"具体矛盾：第12章写A，第18章写成B","suggestion":"最小改法"}]}',
  "没有发现问题就输出 {\"issues\":[]}。",
].join("\n");

const SYSTEM_GLOBAL = [
  "你在做全书连贯性检查。下面按顺序给出每一章的一句话摘要。",
  "只找跨章硬伤：同一事件被写成两次、时间线倒置、人物状态互斥、能力/物品状态倒退、伏笔埋了却过期未回收。",
  "不要评价文采，不要提剧情建议，不要编造摘要里没有的信息。",
  "只输出 JSON。",
  '【输出格式】{"issues":[{"severity":"error|warn|info","type":"时间线|人物|能力|物品|伏笔","chapters":[3,27],"description":"具体矛盾","suggestion":"最小改法"}]}',
  "没有发现问题就输出 {\"issues\":[]}。",
].join("\n");

/**
 * 全文检测：本地结构检查 + 分段 LLM 连续性检查 + 全书摘要总检。
 * 报告写入 app_config，页面刷新后仍能看到上一次结果。
 */
export async function runAudit(
  projectId: string,
  opts: AuditOptions,
  ctx: AuditContext,
  db: Db = ensureMigrated(),
): Promise<AuditReport> {
  const rows = db
    .prepare(
      `SELECT chapter_idx, title, word_count, content FROM chapter
        WHERE project_id = ? ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as {
    chapter_idx: number;
    title: string;
    word_count: number;
    content: string;
  }[];
  const written = rows.filter((r) => r.word_count > 300 && r.content.length > 0);
  if (written.length === 0) throw new Error("正文还没写，暂无可检测内容");

  const minIdx = written[0].chapter_idx;
  const maxIdx = written[written.length - 1].chapter_idx;
  const pick = (v: unknown, fallback: number): number => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const from = Math.max(minIdx, pick(opts.from, minIdx));
  const to = Math.min(maxIdx, Math.max(from, pick(opts.to, maxIdx)));
  const scope = written.filter((r) => r.chapter_idx >= from && r.chapter_idx <= to);
  if (scope.length === 0) throw new Error(`第 ${from}–${to} 章没有可检测的正文`);

  const writtenSet = new Set(written.map((r) => r.chapter_idx));
  /** 章号去重并排序：模型偶尔会重复输出同一章，前端列表会因此报重复 key */
  const uniqChapters = (nums: number[]): number[] =>
    [...new Set(nums.filter((n) => writtenSet.has(n)))].sort((a, b) => a - b);

  const outlineRows = db
    .prepare(`SELECT chapter_idx, goal FROM outline_chapter WHERE project_id = ?`)
    .all(projectId) as unknown as { chapter_idx: number; goal: string }[];
  const outlines = new Map(outlineRows.map((r) => [r.chapter_idx, r.goal]));

  const summaryRows = db
    .prepare(`SELECT chapter_idx, l1, l2 FROM chapter_summary WHERE project_id = ?`)
    .all(projectId) as unknown as { chapter_idx: number; l1: string; l2: string }[];
  const summaries = new Map(summaryRows.map((r) => [r.chapter_idx, r]));

  const volumeRows = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as unknown as { idx: number; title: string; from_chapter: number; to_chapter: number }[];

  // 把书的类型和主线交代给审校模型，避免把快穿/副本的「有意换世界」当成矛盾
  const projectRow = db
    .prepare(`SELECT title, channel, genre FROM project WHERE id = ?`)
    .get(projectId) as unknown as { title: string; channel: string | null; genre: string | null } | undefined;
  const bookRow = db
    .prepare(`SELECT logline, ending FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as { logline: string; ending: string } | undefined;
  let contract = "";
  try {
    contract = genreContract(projectId, db);
  } catch {
    contract = "";
  }
  const bookContext = [
    `书名：${projectRow?.title ?? ""}`,
    projectRow ? `频道/题材：${projectRow.channel ?? ""} · ${projectRow.genre ?? ""}` : "",
    bookRow?.logline ? `主线：${bookRow.logline}` : "",
    bookRow?.ending ? `结局方向：${bookRow.ending}` : "",
    "【检测口径】",
    "1. 只报同一世界/同一副本内部的矛盾；明确写出的世界切换、副本跳转不是矛盾，除非跳转前后状态没有交代。",
    "2. 数值、物品、能力的变化如果文中给了代价或说明，即使变化很大也不算矛盾；只报「前后互斥且无解释」的情况。",
    "3. 不要提剧情偏好，不要要求重写，只指出可定位的硬伤。",
    contract ? `【题材契约】\n${contract.slice(0, 1200)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const local: AuditIssue[] = [];

  // 1. 区间内缺章 / 字数不足
  const shortRows = new Map(rows.map((r) => [r.chapter_idx, r.word_count]));
  for (let i = from; i <= to; i++) {
    const wc = shortRows.get(i);
    if (wc === undefined) {
      local.push({
        severity: "warn",
        type: "缺章",
        chapters: [i],
        description: `第 ${i} 章没有正文，正文序列在这里断了`,
        suggestion: "补齐这一章，或确认是否漏写",
        source: "local",
      });
    } else if (wc <= 300) {
      local.push({
        severity: "warn",
        type: "未完成",
        chapters: [i],
        description: `第 ${i} 章只有 ${wc} 字，正文还没完成，连续性无法判断`,
        suggestion: "先写完这一章再跑全文检测",
        source: "local",
      });
    }
  }

  // 2. 正文没有对应章纲 / 章纲没有正文
  const missingOutline = scope.filter((r) => !outlines.has(r.chapter_idx)).map((r) => r.chapter_idx);
  if (missingOutline.length > 0) {
    local.push({
      severity: "warn",
      type: "章纲",
      chapters: missingOutline.slice(0, 8),
      description: `第 ${missingOutline.slice(0, 8).join("、")}${missingOutline.length > 8 ? " 等" : ""} 章有正文但没有章纲，无法核对是否偏离计划`,
      suggestion: "补排这些章的章纲，或确认它们是临时加写",
      source: "local",
    });
  }

  // 3. 卷区间没覆盖到的章
  const noVolume = scope
    .filter((r) => !volumeRows.some((v) => r.chapter_idx >= v.from_chapter && r.chapter_idx <= v.to_chapter))
    .map((r) => r.chapter_idx);
  if (noVolume.length > 0) {
    local.push({
      severity: "warn",
      type: "卷结构",
      chapters: noVolume.slice(0, 8),
      description: `第 ${noVolume.slice(0, 8).join("、")}${noVolume.length > 8 ? " 等" : ""} 章不在任何卷的区间里`,
      suggestion: "检查卷骨架是否有空档，必要时用「追加章节」重排",
      source: "local",
    });
  }

  // 4. 到期未回收的伏笔
  const overdue = db
    .prepare(
      `SELECT key, title, due_chapter FROM foreshadow
        WHERE project_id = ? AND due_chapter IS NOT NULL AND due_chapter <= ?
          AND status NOT IN ('paid_off','abandoned')
        ORDER BY due_chapter`,
    )
    .all(projectId, to) as unknown as { key: string; title: string; due_chapter: number }[];
  for (const f of overdue.slice(0, 10)) {
    local.push({
      severity: "warn",
      type: "伏笔",
      chapters: [f.due_chapter],
      description: `伏笔「${f.title || f.key}」计划在第 ${f.due_chapter} 章前回收，但正文到第 ${to} 章仍未标记回收`,
      suggestion: "补一次回收，或把 due 章往后调整",
      source: "local",
    });
  }

  ctx.setProgress({ message: `本地结构检查完成，发现 ${local.length} 个问题，开始连续性检测…`, done: 0, total: 1 });

  const llmIssues: AuditIssue[] = [];
  const cfg = requireLlm(db);
  // 6 章一段：段越小越不容易超时，报告覆盖更稳定
  const chunkSize = 6;
  let failedChunks = 0;
  const chunks: { from: number; to: number; items: typeof scope }[] = [];
  for (let i = 0; i < scope.length; i += chunkSize) {
    const items = scope.slice(i, i + chunkSize);
    chunks.push({ from: items[0].chapter_idx, to: items[items.length - 1].chapter_idx, items });
  }
  const totalSteps = chunks.length + (scope.length >= 6 ? 1 : 0);

  for (let ci = 0; ci < chunks.length; ci++) {
    if (ctx.signal.aborted) throw new Error("已停止");
    const chunk = chunks[ci];
    ctx.setProgress({
      message: `正在检测第 ${chunk.from}–${chunk.to} 章的连续性…`,
      done: ci,
      total: totalSteps,
      current: chunk.to,
    });

    const text = chunk.items
      .map((c) => {
        const s = summaries.get(c.chapter_idx);
        const body = s?.l2?.trim() ? s.l2 : c.content.slice(0, 1800);
        const goal = outlines.get(c.chapter_idx);
        return `【第${c.chapter_idx}章${c.title ? `《${c.title}》` : ""}】\n章纲目标：${goal || "（无）"}\n内容：${body}`;
      })
      .join("\n\n");

    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          schema: batchSchema,
          stage: `audit.chunk.${chunk.from}-${chunk.to}`,
          maxTokens: 2500,
          temperature: 0.2,
          timeoutMs: 240_000,
          repairs: attempt === 0 ? 1 : 0,
          signal: ctx.signal,
          system: SYSTEM_CHUNK,
          user: `${bookContext}\n\n以下是第 ${chunk.from}–${chunk.to} 章。请找出这些章节内部以及它们之间的连续性硬伤。\n\n${text}`,
          onUsage: (u) => logUsage(db, projectId, `audit.chunk.${chunk.from}-${chunk.to}`, u),
        });
        for (const it of value.issues) {
          llmIssues.push({
            ...it,
            chapters: uniqChapters(it.chapters),
            source: "llm",
          });
        }
        done = true;
      } catch (e) {
        if (ctx.signal.aborted) throw new Error("已停止");
      }
    }
    // 重试后仍失败：计入覆盖率，而不是伪装成一条「问题」
    if (!done) failedChunks += 1;
  }

  // 全书摘要总检：只跑一次，专门抓跨段矛盾
  if (scope.length >= 6) {
    if (ctx.signal.aborted) throw new Error("已停止");
    ctx.setProgress({ message: "正在做全书摘要总检…", done: chunks.length, total: totalSteps, current: to });
    const lines = scope
      .map((c) => {
        const s = summaries.get(c.chapter_idx);
        return `第${c.chapter_idx}章：${s?.l1 || c.content.slice(0, 80).replace(/\n/g, " ")}`;
      })
      .join("\n");
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          schema: batchSchema,
          stage: `audit.global.${from}-${to}`,
          maxTokens: 2500,
          temperature: 0.2,
          timeoutMs: 240_000,
          repairs: attempt === 0 ? 1 : 0,
          signal: ctx.signal,
          system: SYSTEM_GLOBAL,
          user: `${bookContext}\n\n以下是全书的章节摘要，请做跨章一致性检查。\n\n${lines}`,
          onUsage: (u) => logUsage(db, projectId, `audit.global.${from}-${to}`, u),
        });
        for (const it of value.issues) {
          llmIssues.push({
            ...it,
            chapters: uniqChapters(it.chapters),
            source: "llm",
          });
        }
        done = true;
      } catch (e) {
        if (ctx.signal.aborted) throw new Error("已停止");
      }
    }
    if (!done) failedChunks += 1;
  }

  const issues = dedupe([...local, ...llmIssues])
    .filter((i) => i.chapters.length > 0 || i.source === "local")
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  const previous = getAuditReport(projectId, db);

  const report: AuditReport = {
    createdAt: now(),
    range: { from, to },
    stats: {
      chapters: scope.length,
      words: scope.reduce((sum, c) => sum + c.word_count, 0),
      outlines: scope.filter((c) => outlines.has(c.chapter_idx)).length,
      summaries: scope.filter((c) => summaries.has(c.chapter_idx)).length,
      failedChunks,
    },
    summary: {
      errors: issues.filter((i) => i.severity === "error").length,
      warnings: issues.filter((i) => i.severity === "warn").length,
      infos: issues.filter((i) => i.severity === "info").length,
    },
    issues,
    diff: previous ? diffIssues(previous.issues, issues) : null,
  };

  saveAuditReport(projectId, report, db);
  ctx.setProgress({
    message: `检测完成：${report.summary.errors} 个错误 / ${report.summary.warnings} 个警告${
      failedChunks > 0 ? `（${failedChunks} 个分段失败）` : ""
    }`,
    done: totalSteps,
    total: totalSteps,
  });
  return report;
}
