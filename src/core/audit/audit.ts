import { z } from "zod";
import { createHash } from "node:crypto";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { now, ulid } from "../util/id.ts";
import { genreContract } from "../recipes/context.ts";
import type { JobProgress } from "../jobs/runner.ts";
import { verifyContinuity } from "../continuity/verify.ts";
import { renderCraftForProject } from "../craft/retrieval.ts";

const evidenceSchema = z.object({
  chapter: z.number().int().min(1),
  quote: z.string().min(6).max(240),
});

const issueSchema = z.object({
  severity: z.enum(["error", "warn", "info"]),
  type: z.string().min(2).max(20),
  chapters: z.array(z.number().int().min(1)).max(8),
  description: z.string().min(6).max(240),
  suggestion: z.string().max(200).optional(),
  /** 每一章各一条原文原句；缺任何一章的问题在入库前会被过滤 */
  evidence: z.array(evidenceSchema).max(8).optional(),
});

const batchSchema = z.object({ issues: z.array(issueSchema).max(12) });

/** 跨段线索筛查：只产出「可疑章节对」，不直接产出问题 */
const candidateSchema = z.object({
  candidates: z
    .array(
      z.object({
        chapters: z.array(z.number().int().min(1)).min(2).max(3),
        fact: z.string().min(6).max(160),
      }),
    )
    .max(8),
});

export { issueSchema as auditIssueSchema };

export type AuditSeverity = "error" | "warn" | "info";

export interface AuditEvidence {
  chapter: number;
  quote: string;
}

export interface AuditIssue {
  severity: AuditSeverity;
  type: string;
  chapters: number[];
  description: string;
  suggestion?: string;
  source: "local" | "llm" | "rule" | "manual";
  /** 每一章各一条正文原句，用来证明问题不是摘要转述或模型臆测 */
  evidence?: AuditEvidence[];
  /** 稳定指纹：类型 + 关键实体/数值，用于跨轮次匹配 */
  fingerprint?: string;
  /** 稳定 id：类型 + 章节 + 证据，跨轮次同一问题不变 */
  id?: string;
  /** 所有涉及章节都找到了原文证据 */
  evidenceComplete?: boolean;
  /** 只有部分章节找到原文证据：保留问题，但修复时只能依据已核实的引文 */
  evidencePartial?: boolean;
}

export interface AuditReport {
  createdAt: number;
  /** full=逐段读正文；facts=事实候选快速检测（召回有限，UI 需标注） */
  mode?: "full" | "facts";
  range: { from: number; to: number };
  stats: {
    chapters: number;
    words: number;
    outlines: number;
    summaries: number;
    failedChunks?: number;
    /** 失败的段（如 "7-9"）：用于告诉用户到底哪几段没检出，而不是只报一个数 */
    failedRanges?: string[];
    /** 因找不到原文依据被过滤的模型问题数 */
    unverified?: number;
    /** 模型原始报出的问题数（未过滤前） */
    rawLlm?: number;
  };
  summary: { errors: number; warnings: number; infos: number };
  issues: AuditIssue[];
  /** 与上一次报告相比的变化，用于解释「为什么这次问题变多了」 */
  diff?: AuditDiff | null;
  /** 本轮计数口径：total=当前问题数，carried=上一轮沿续，newFound=本轮新检出，resolved=上一轮已消失 */
  counts?: { total: number; carried: number; newFound: number; resolved: number };
  /** 最近 5 轮修复/检测的净变化，用于判断是否还在改善 */
  history?: AuditRound[];
}

export interface AuditRound {
  at: number;
  resolved: number;
  added: number;
  retained: number;
  errors: number;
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
  /** 修复后的定向复检：只返回结果，不覆盖整本报告 */
  persist?: boolean;
  /** full=逐段读正文（默认）；facts=先看摘要/状态卡找候选，再只读相关章正文（调用少、依赖事实卡质量） */
  mode?: "full" | "facts";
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
    const report = JSON.parse(row.value_json) as AuditReport;
    // 兼容旧格式：evidence 不是数组的一律丢弃，避免修复/页面读到字符串证据
    report.issues = (report.issues ?? []).map((i) => ({
      ...i,
      evidence: Array.isArray(i.evidence) ? i.evidence : undefined,
    }));
    // 旧报告没有指纹：读取时补齐，保证和本轮问题可比
    if (report.issues.some((i) => !i.fingerprint)) {
      try {
        const entities = loadAuditEntities(projectId, db);
        report.issues = report.issues.map((i) =>
          i.fingerprint ? i : { ...i, fingerprint: issueFingerprint(i, entities) },
        );
      } catch {
        /* 读报告不因为指纹补齐失败而中断 */
      }
    }
    report.issues.sort(auditIssueOrder);
    report.issues = report.issues.map((i) => (i.id ? i : { ...i, id: issueId(i) }));
    return report;
  } catch {
    return null;
  }
}

/** 只有同一模式的报告才可比：完整检测与规则检测的清单口径不同，跨模式比较会产生假的「已消失」。 */
export function comparableReport(prev: AuditReport | null, mode: "full" | "facts"): AuditReport | null {
  if (!prev) return null;
  return (prev.mode ?? "full") === mode ? prev : null;
}

export function saveAuditReport(projectId: string, report: AuditReport, db: Db): void {  report.issues = report.issues.map((i) => (i.id ? i : { ...i, id: issueId(i) }));
  if (report.diff) {
    report.counts = {
      total: report.issues.length,
      carried: report.diff.retained,
      newFound: report.diff.addedCount,
      resolved: report.diff.resolvedCount,
    };
    const last = report.history?.[report.history.length - 1];
    if (!last || last.at !== report.createdAt) {
      report.history = [
        ...(report.history ?? []),
        {
          at: report.createdAt,
          resolved: report.diff.resolvedCount,
          added: report.diff.addedCount,
          retained: report.diff.retained,
          errors: report.summary.errors,
        },
      ].slice(-5);
    }
  }
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key(projectId), JSON.stringify(report), report.createdAt);
}

/**
 * 同一问题跨轮次不变的身份（L4 事实键）。
 *
 * 旧版把证据原句也哈希进去：原文改一个字、模型换一句引文，就会变成一条「新问题」，
 * 于是每轮检测都能刷出一百多条，永远修不完。现在身份只取
 * 「类型 + 章节 + 描述里的数字」——措辞、引文、证据顺序都不再影响身份。
 * 没有数字的问题退回指纹（类型 + 关键实体）。
 */
export function issueId(issue: AuditIssue): string {
  // 章节号已在 chapters 里；描述中的「第 N 章」只是措辞，不应影响事实键，
  // 否则同一处矛盾换一种说法就会被当成新问题。
  const text = `${issue.description} ${issue.suggestion ?? ""}`.replace(/第\s*\d+\s*[章卷]/g, " ");
  const numbers = [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)]
    .map((m) => m[0].replace(/[,，]/g, ""))
    .filter((n) => n !== "")
    .sort();
  const chapters = [...issue.chapters].sort((a, b) => a - b).join(",");
  const base = numbers.length
    ? `${issue.type}|${chapters}|${numbers.join("+")}`
    : `${issue.type}|${chapters}|${issue.fingerprint ?? ""}`;
  return createHash("sha1").update(base).digest("hex").slice(0, 16);
}

function logUsage(db: Db, projectId: string, stage: string, u: { model: string; promptTokens: number; completionTokens: number; latencyMs: number }): void {
  db.prepare(
    `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
     VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
  ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
}

function normText(s: string): string {
  // 去掉所有空白、标点和符号，只留下文字与数字；避免全角/半角、引号差异导致证据匹配失败
  return s.replace(/[\s\p{P}\p{S}]/gu, "");
}

/** 证据匹配用：和正文使用同一套归一化 */
function normEvidence(s: string): string {
  return normText(s);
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

/** 正文节选：开头 + 结尾，中间标注省略，避免只给摘要 */
export function chapterExcerpt(content: string, head = 1000, tail = 700): string {
  const text = content.trim();
  if (text.length <= head + tail) return text;
  return [
    text.slice(0, head),
    `……（中间省略 ${text.length - head - tail} 字）……`,
    text.slice(-tail),
  ].join("\n");
}

/**
 * 检测用正文：默认覆盖全文。
 * 超过上限时才按「头 + 中 + 尾」三段取，保证中段不再整段失明（旧实现只给头 1000 + 尾 700）。
 */
export function auditText(content: string, cap = 7000): string {
  const text = content.trim();
  if (text.length <= cap) return text;
  const part = Math.floor((cap - 40) / 3);
  const midStart = Math.max(part, Math.floor(text.length / 2 - part / 2));
  return [
    text.slice(0, part),
    `……（中间跳过 ${midStart - part} 字）……`,
    text.slice(midStart, midStart + part),
    `……（中间跳过 ${Math.max(0, text.length - part - midStart - part)} 字）……`,
    text.slice(-part),
  ].join("\n");
}

/** 小说里的专名（人物/设定/伏笔/金手指），用来生成问题指纹 */
export function loadAuditEntities(projectId: string, db: Db): string[] {
  const names = new Set<string>();
  const push = (v: unknown) => {
    if (typeof v !== "string") return;
    const s = v.trim();
    // 过滤 key 形式的英文 slug（world.geo / protagonist_voice），只留可读专名
    if (s.length < 2 || s.length > 12 || /[._a-zA-Z]/.test(s)) return;
    names.add(s);
  };
  const queries = [
    `SELECT name AS v FROM character WHERE project_id = ?`,
    `SELECT title AS v FROM setting_entry WHERE project_id = ?`,
    `SELECT title AS v FROM foreshadow WHERE project_id = ?`,
    `SELECT key AS v FROM foreshadow WHERE project_id = ?`,
    `SELECT name AS v FROM golden_finger WHERE project_id = ?`,
    `SELECT key AS v FROM canon_constraint WHERE project_id = ?`,
  ];
  for (const sql of queries) {
    try {
      const rows = db.prepare(sql).all(projectId) as unknown as { v: string }[];
      for (const r of rows) push(r.v);
    } catch {
      /* 表结构不一致时跳过，指纹退化为数字/引号词 */
    }
  }
  return [...names].sort((a, b) => b.length - a.length);
}

function keyTokens(text: string, entities: string[]): string[] {
  const tokens = new Set<string>();
  for (const e of entities) if (text.includes(e)) tokens.add(e);
  for (const m of text.matchAll(/\d+(?:\.\d+)?%?/g)) tokens.add(m[0]);
  for (const m of text.matchAll(/[「『“"]([^」』”"]{2,12})[」』”"]/g)) tokens.add(m[1]);
  return [...tokens].sort();
}

/** 类型 + 关键实体/数值：换措辞后也能认出是同一条问题 */
export function issueFingerprint(issue: AuditIssue, entities: string[]): string {
  return `${issue.type}|${keyTokens(issue.description, entities).slice(0, 8).join(",")}`;
}

/** 指纹里的关键实体/数值足够具体，才允许直接认成同一条 */
function strongFingerprint(fp: string): boolean {
  const parts = (fp.split("|")[1] ?? "").split(",").filter(Boolean);
  if (parts.length >= 2) return true;
  return parts.some((p) => p.replace(/\D/g, "").length >= 2);
}

/** 同一条问题：类型相同、章节有交集，指纹足够具体且相同，或描述接近 */
export function sameAuditIssue(a: AuditIssue, b: AuditIssue): boolean {
  if (a.type !== b.type) return false;
  if (!a.chapters.some((n) => b.chapters.includes(n))) return false;
  const fa = a.fingerprint ?? "";
  const fb = b.fingerprint ?? "";
  if (fa && fb && fa === fb && strongFingerprint(fa)) return true;
  return similarity(a.description, b.description) >= 0.3;
}

/** 事实签名：类型 + 章节 + 数字 + 引号实体。同一事实换说法仍会合并 */
function factSignature(issue: AuditIssue): string | null {
  const raw = `${issue.description} ${issue.suggestion ?? ""}`;
  const nums = [...new Set((raw.match(/-?\d[\d,]*(?:\.\d+)?%?/g) ?? []).map((s) => s.replace(/,/g, "")))].sort();
  const quotes = [...new Set((raw.match(/[「『“"]([^」』”"]{2,12})[」』”"]/g) ?? []).map((s) => s.slice(1, -1)))].sort();
  if (!nums.length && !quotes.length) return null;
  return `${issue.type}|${[...issue.chapters].sort((a, b) => a - b).join(",")}|${nums.join(",")}|${quotes.join(",")}`;
}

/** 合并重复问题：同一事实签名、同一条指纹、同一句原文证据，或描述高度相似 */
export function dedupeAuditIssues(issues: AuditIssue[]): AuditIssue[] {
  const numbersOf = (s: AuditIssue): string => {
    const text = `${s.description} ${s.suggestion ?? ""}`.replace(/第\s*\d+\s*[章卷]/g, " ");
    return [...new Set((text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/[,，]/g, "")))]
      .sort()
      .join(",");
  };
  const out: AuditIssue[] = [];
  for (const issue of issues) {
    const sig = factSignature(issue);
    const nums = numbersOf(issue);
    const hit = out.find((o) => {
      const osig = factSignature(o);
      if (sig && osig && sig === osig) return true;
      if (o.type !== issue.type) return false;
      if (!o.chapters.some((n) => issue.chapters.includes(n))) return false;
      // 同一组数字 + 同类型 + 章节相交：几乎一定是同一处矛盾换了说法
      if (nums && nums === numbersOf(o)) return true;
      const fa = o.fingerprint ?? "";
      const fb = issue.fingerprint ?? "";
      if (fa && fb && fa === fb && strongFingerprint(fa)) return true;
      const evKey = (ev?: AuditEvidence[]) =>
        (ev ?? [])
          .map((e) => `${e.chapter}:${normEvidence(e.quote)}`)
          .sort()
          .join("|");
      const ea = evKey(o.evidence);
      const eb = evKey(issue.evidence);
      if (ea.length >= 8 && ea === eb) return true;
      return similarity(o.description, issue.description) >= 0.5;
    });
    if (hit) {
      if (SEVERITY_ORDER[issue.severity] < SEVERITY_ORDER[hit.severity]) hit.severity = issue.severity;
      for (const n of issue.chapters) {
        if (hit.chapters.length < 8 && !hit.chapters.includes(n)) hit.chapters.push(n);
      }
      if (!hit.evidence && issue.evidence) hit.evidence = issue.evidence;
      else if (issue.evidence?.length) {
        const have = new Set((hit.evidence ?? []).map((e) => `${e.chapter}:${normEvidence(e.quote)}`));
        const add = issue.evidence.filter((e) => !have.has(`${e.chapter}:${normEvidence(e.quote)}`));
        if (add.length) hit.evidence = [...(hit.evidence ?? []), ...add].slice(0, 8);
      }
      continue;
    }
    out.push({ ...issue, chapters: [...issue.chapters] });
  }
  return out;
}

export function diffAuditIssues(prev: AuditIssue[], next: AuditIssue[]): AuditDiff {
  const used = new Set<number>();
  const resolved: AuditIssue[] = [];
  let retained = 0;
  for (const old of prev) {
    // 优先按稳定 id 配对，其次退回指纹/描述相似
    const idx = next.findIndex(
      (n, i) => !used.has(i) && ((old.id && n.id && old.id === n.id) || sameAuditIssue(old, n)),
    );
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

/**
 * 修复前检查：问题引用的原文是否还在。
 * 前序章节一旦被改写，后续条目的“矛盾描述”就过期了，不能再拿来改下一章。
 */
export function issueEvidenceStillValid(projectId: string, issue: AuditIssue, db: Db): boolean {
  if (!issue.evidence?.length) return false;
  const chapters = [...new Set(issue.evidence.map((e) => e.chapter))];
  if (!chapters.length) return false;
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx IN (${chapters.map(() => "?").join(",")})`,
    )
    .all(projectId, ...chapters) as unknown as { chapter_idx: number; content: string }[];
  const byChapter = new Map(rows.map((r) => [r.chapter_idx, normEvidence(r.content)]));
  return issue.evidence.every((ev) => {
    const parts = ev.quote
      .replace(/（?中间省略\s*\d+\s*字）?/g, "……")
      .trim()
      .split(/…+|\.{3,}|\[\s*省略\s*\]/)
      .map(normEvidence)
      .filter((p) => p.length >= 6);
    return (
      parts.length > 0 && parts.every((p) => (byChapter.get(ev.chapter) ?? "").includes(p))
    );
  });
}

/**
 * 把模型问题落到正文上：
 * - 没有 evidence 或 evidence 在相关章节正文里找不到 → 丢弃（摘要转述/臆测）
 * - 所有问题补齐稳定指纹，并标出只能人工处理的类型
 */
export function groundAuditIssues(
  projectId: string,
  issues: AuditIssue[],
  db: Db,
): { issues: AuditIssue[]; unverified: number } {
  const entities = loadAuditEntities(projectId, db);
  const rows = db
    .prepare(`SELECT chapter_idx, content FROM chapter WHERE project_id = ?`)
    .all(projectId) as unknown as { chapter_idx: number; content: string }[];
  const byChapter = new Map(rows.map((r) => [r.chapter_idx, normEvidence(r.content)]));
  let unverified = 0;
  const kept: AuditIssue[] = [];

  for (const issue of issues) {
    const fingerprint = issue.fingerprint ?? issueFingerprint(issue, entities);
    if (issue.source === "llm") {
      const items = issue.evidence ?? [];
      const required = (issue.chapters.length ? issue.chapters : [...byChapter.keys()]).filter((n) =>
        byChapter.has(n),
      );
      if (!items.length || required.length === 0) {
        unverified++;
        continue;
      }
      const covered = new Set<number>();
      const validEvidence: AuditEvidence[] = [];
      for (const ev of items) {
        if (!required.includes(ev.chapter)) continue;
        const parts = ev.quote
          .replace(/（?中间省略\s*\d+\s*字）?/g, "……")
          .trim()
          .split(/…+|\.{3,}|\[\s*省略\s*\]/)
          .map(normEvidence)
          .filter((p) => p.length >= 6);
        if (!parts.length || !parts.every((p) => (byChapter.get(ev.chapter) ?? "").includes(p))) {
          // 这条引文核对失败：剔除即可，其余章的引文仍可用
          continue;
        }
        covered.add(ev.chapter);
        validEvidence.push(ev);
      }
      // 一条能核实的原文都没有 → 丢弃（摘要转述/臆测）
      if (validEvidence.length === 0) {
        unverified++;
        continue;
      }
      // 涉及多章但只有部分章有原文：保留问题，标 partial，只带可核实的证据
      const partial = required.some((n) => !covered.has(n));
      const keptIssue: AuditIssue = {
        ...issue,
        evidence: validEvidence,
        fingerprint,
        evidenceComplete: !partial,
        evidencePartial: partial,
      };
      keptIssue.id = issue.id ?? issueId(keptIssue);
      kept.push(keptIssue);
      continue;
    }
    const plain: AuditIssue = { ...issue, fingerprint };
    plain.id = issue.id ?? issueId(plain);
    kept.push(plain);
  }

  return { issues: kept, unverified };
}

const SEVERITY_ORDER: Record<AuditSeverity, number> = { error: 0, warn: 1, info: 2 };

/** 同级问题保持报告顺序；修复阶段统一由队列处理 */
export function auditIssueOrder(a: AuditIssue, b: AuditIssue): number {
  return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
}

/** 把写作知识库拼到审校系统提示后面（导出便于测试注入是否生效） */
export function appendAuditCraft(base: string, craft: string): string {
  return craft ? `${base}\n\n${craft}` : base;
}

const SYSTEM_CHUNK = [
  "你是这部小说的连续性审校。只找硬伤，不做文笔评价，不提剧情偏好。",
  "下面每章会给章纲、摘要和正文节选。摘要只用于定位，不能作为报错依据；必须按正文节选核对。",
  "重点检查：",
  "1. 人物：姓名、身份、关系、称呼前后矛盾；已死/离场人物再次正常出场。",
  "2. 时间线：事件顺序倒置、同一天发生了互斥的事、季节/年龄倒退。",
  "3. 能力与资源：等级/功法/伤势倒退；物品已经丢失或用掉却再次出现。",
  "4. 设定：地点、势力、世界规则前后冲突；与章纲目标明显不符。",
  "5. 伏笔：明确写了却没有回收，或回收方式与埋设时矛盾。",
  "【排除项】没有铺垫、没有介绍、节奏拖沓、人物未提前登记都不算硬伤；只有事实互斥才报。伏笔只要还有回收空间就不算问题，除非已经过了明确期限或被后续内容明确否定。同一人物用身份称呼和姓名交替不算矛盾，除非原文明确写成两个人；某一章没出现姓名也不算矛盾。物品碎裂后，后文使用残片/碎片/余韵不算「再次出现」，只要文本写明了残片状态和代价；只有残片被写成完好物品时才报。",
  "description 只能使用正文节选中的事实，不得引用摘要或章纲。",
  "【证据要求】chapters 里列出的每一章都要给一条 evidence：从该章正文节选里逐字复制一句原话（不少于 10 个字），不得改写、不得拼接。缺任何一章的原句就不要报这条问题。",
  "suggestion 必须写成可执行的跨章修复方案：先写基准（取哪一章的哪个事实），再写需要改哪些章的哪句话、改成什么；不要写“建议统一/建议调整”这种空话。",
  "【判定口径】回忆、转述、假设、预判、计划都不算「当前发生」；只有当前发生的动作/状态，才能和另一章的当前状态构成矛盾。",
  "只输出 JSON，不要解释。",
  '【输出格式】{"issues":[{"severity":"error|warn|info","type":"人物|时间线|能力|物品|设定|伏笔","chapters":[12,18],"description":"具体矛盾：第12章写A，第18章写成B","suggestion":"最小改法","evidence":[{"chapter":12,"quote":"第12章原文原句"},{"chapter":18,"quote":"第18章原文原句"}]}]}',
  "没有发现问题就输出 {\"issues\":[]}。",
].join("\n");

const SYSTEM_GLOBAL = [
  "你在做长篇小说的跨段线索筛查。下面只给你每章一句话摘要。",
  "你的任务不是下结论，而是找出值得回正文核对的跨章可疑事实对（最多 8 条）。",
  "只关注：同一事件被写成两次、时间线倒置、人物死活/身份互斥、能力或物品状态倒退、伏笔过期未回收。",
  "每条给出 2–3 个章号和一句要核对的具体事实（谁/什么/数值）。摘要里看不出来的不要编。",
  "只输出 JSON。",
  '【输出格式】{"candidates":[{"chapters":[3,27],"fact":"第3章说X，第27章似乎写成Y"}]}',
  "没有可疑线索就输出 {\"candidates\":[]}。",
].join("\n");

const SYSTEM_VERIFY_GLOBAL = [
  "你在核对若干条跨章线索。下面按线索分组给出相关章节的正文节选。",
  "逐条核对：某条线索在原文里能直接证明两边互斥，才为它写问题；回忆、转述、推测、伏笔未到回收期都不算。",
  "没有铺垫、没有介绍、节奏问题也不算硬伤；只有事实互斥才报。同一人物用身份称呼和姓名交替不算矛盾，除非原文明确写成两个人。物品碎裂后，后文使用残片/碎片/余韵不算「再次出现」，除非残片被写成完好物品。",
  "description 只能使用正文事实，不得引用摘要或章纲。",
  "suggestion 必须写成可执行的跨章修复方案：先写基准（取哪一章的哪个事实），再写需要改哪些章的哪句话、改成什么；不要写“建议统一/建议调整”这种空话。",
  "如果正文不支持这条线索，直接输出空数组；不要为了迎合线索而报问题。",
  "【证据要求】chapters 里列出的每一章都要给一条 evidence：从该章正文节选里逐字复制一句原话（不少于 10 个字），不得改写、不得用摘要代替。缺任何一章的原句就不要报。",
  "只输出 JSON。",
  '【输出格式】{"issues":[{"severity":"error|warn|info","type":"人物|时间线|能力|物品|设定|伏笔","chapters":[12,18],"description":"具体矛盾","suggestion":"最小改法","evidence":[{"chapter":12,"quote":"原文原句"},{"chapter":18,"quote":"原文原句"}]}]}',
  "没有确认的问题就输出 {\"issues\":[]}。",
].join("\n");

/**
 * 不调模型的本地结构检查：缺章/未完成/章纲缺失/卷空档/到期未回收伏笔。
 * 抽出来是为了让「重算本地检查」能在不重跑 LLM 的情况下刷新这几类问题。
 */
export function collectLocalIssues(
  projectId: string,
  from: number,
  to: number,
  db: Db,
  rows: { chapter_idx: number; word_count: number }[],
  scope: { chapter_idx: number }[],
  outlines: Map<number, string>,
  volumeRows: { from_chapter: number; to_chapter: number }[],
): AuditIssue[] {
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

  // 2. 结尾没有收束标点的章（流式截断最常见，肉眼看字数不一定能发现）
  const tailRows = db
    .prepare(`SELECT chapter_idx, content FROM chapter WHERE project_id = ? AND chapter_idx BETWEEN ? AND ? AND word_count > 300`)
    .all(projectId, from, to) as unknown as { chapter_idx: number; content: string }[];
  const truncated = tailRows
    .filter((r) => !/[。！？…”’」』）)\]】]$/.test(r.content.trim()))
    .map((r) => r.chapter_idx);
  if (truncated.length > 0) {
    local.push({
      severity: "error",
      type: "截断",
      chapters: truncated.slice(0, 8),
      description: `第 ${truncated.slice(0, 8).join("、")}${truncated.length > 8 ? " 等" : ""} 章结尾没有收束标点，正文疑似在生成中途被截断`,
      suggestion: "对这一章点「重新生成」或「整章重写」，把结尾补完整再检测",
      source: "local",
    });
  }

  // 3. 正文没有对应章纲 / 章纲没有正文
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

  return local;
}

/**
 * 只重算本地结构问题并合并进已保存的报告（不调模型）。
 * 用于「伏笔状态同步后，把假阳性从报告里清掉」。
 */
export function refreshLocalAuditIssues(
  projectId: string,
  db: Db = ensureMigrated(),
): { removed: number; added: number; report: AuditReport } | null {
  const report = getAuditReport(projectId, db);
  if (!report) return null;

  const rows = db
    .prepare(`SELECT chapter_idx, word_count FROM chapter WHERE project_id = ? ORDER BY chapter_idx`)
    .all(projectId) as unknown as { chapter_idx: number; word_count: number }[];
  const written = rows.filter((r) => r.word_count > 300);
  const { from, to } = report.range;
  const scope = written.filter((r) => r.chapter_idx >= from && r.chapter_idx <= to);
  const outlines = new Map(
    (
      db.prepare(`SELECT chapter_idx, goal FROM outline_chapter WHERE project_id = ?`).all(projectId) as unknown as {
        chapter_idx: number;
        goal: string;
      }[]
    ).map((r) => [r.chapter_idx, r.goal]),
  );
  const volumeRows = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as unknown as { idx: number; title: string; from_chapter: number; to_chapter: number }[];

  const fresh = collectLocalIssues(projectId, from, to, db, rows, scope, outlines, volumeRows);
  const before = report.issues.filter((i) => i.source === "local");
  const issueKey = (i: AuditIssue): string => `${i.type}|${i.chapters.join(",")}|${i.description}`;
  const beforeKeys = new Set(before.map(issueKey));
  const freshKeys = new Set(fresh.map(issueKey));
  const removed = before.filter((i) => !freshKeys.has(issueKey(i))).length;
  const added = fresh.filter((i) => !beforeKeys.has(issueKey(i))).length;

  const issues = [...report.issues.filter((i) => i.source !== "local"), ...fresh].sort(auditIssueOrder);
  const next: AuditReport = {
    ...report,
    summary: {
      errors: issues.filter((i) => i.severity === "error").length,
      warnings: issues.filter((i) => i.severity === "warn").length,
      infos: issues.filter((i) => i.severity === "info").length,
    },
    issues,
  };
  saveAuditReport(projectId, next, db);
  return { removed, added, report: next };
}

/**
 * 全文检测：本地结构检查 + 分段正文审校 + 跨段线索回正文核对。
 * 模型问题必须能落到正文原句上，否则在入库前过滤。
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
  const scopeSet = new Set(scope.map((r) => r.chapter_idx));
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

  // 写作知识库：单章检测取「章节质检」方法论；整本检测再叠上「全文检测」的方法论
  const wholeBook = scope.length === written.length && from === minIdx && to === maxIdx;
  const auditCraft = await renderCraftForProject(
    projectId,
    "chapter.audit",
    [projectRow?.genre ?? "", projectRow?.channel ?? "", ...scope.slice(0, 4).map((c) => outlines.get(c.chapter_idx) ?? "")]
      .filter(Boolean)
      .join(" "),
    db,
    600,
  );
  const wholeCraft = wholeBook
    ? await renderCraftForProject(projectId, "wholebook.audit", `${projectRow?.title ?? ""} ${projectRow?.genre ?? ""} 整书 一致性 体检 伏笔`, db, 600)
    : "";
  const craftText = [auditCraft, wholeCraft].filter(Boolean).join("\n\n");
  const withCraft = (base: string): string => appendAuditCraft(base, craftText);

  const local = collectLocalIssues(projectId, from, to, db, rows, scope, outlines, volumeRows);

  if (opts.mode === "facts") {
    ctx.setProgress({ message: "本地结构检查完成，开始规则扫描（不调用模型）…", done: 0, total: 1 });
    const rules = verifyContinuity(projectId, db, { from, to });
    const grounded = groundAuditIssues(projectId, [...local, ...rules], db);
    const issues = dedupeAuditIssues(grounded.issues)
      .filter((i) => i.chapters.length > 0 || i.source === "local")
      .sort(auditIssueOrder);
    const previous = opts.persist === false ? null : comparableReport(getAuditReport(projectId, db), "facts");
    const report: AuditReport = {
      createdAt: now(),
      mode: "facts",
      range: { from, to },
      stats: {
        chapters: scope.length,
        words: scope.reduce((sum, c) => sum + c.word_count, 0),
        outlines: scope.filter((c) => outlines.has(c.chapter_idx)).length,
        summaries: scope.filter((c) => summaries.has(c.chapter_idx)).length,
        failedChunks: 0,
        unverified: grounded.unverified,
        rawLlm: 0,
      },
      summary: {
        errors: issues.filter((i) => i.severity === "error").length,
        warnings: issues.filter((i) => i.severity === "warn").length,
        infos: issues.filter((i) => i.severity === "info").length,
      },
      issues,
      diff: previous ? diffAuditIssues(previous.issues, issues) : null,
    };
    if (opts.persist !== false) saveAuditReport(projectId, report, db);
    ctx.setProgress({
      message: `规则检测完成：${report.summary.errors} 个错误 / ${report.summary.warnings} 个警告（0 次模型调用）`,
      done: 1,
      total: 1,
    });
    return report;
  }


  ctx.setProgress({ message: `本地结构检查完成，发现 ${local.length} 个问题，开始连续性检测…`, done: 0, total: 1 });

  const llmIssues: AuditIssue[] = [];
  let rawLlm = 0;
  const cfg = requireLlm(db);
  // 3 章一段：配合 auditText 全文覆盖，单段约 2 万字，避免超长导致截断或超时
  const chunkSize = 3;
  let failedChunks = 0;
  const failedRanges: string[] = [];
  const failedReasons: string[] = [];
  const chunks: { from: number; to: number; items: typeof scope }[] = [];
  for (let i = 0; i < scope.length; i += chunkSize) {
    const items = scope.slice(i, i + chunkSize);
    chunks.push({ from: items[0].chapter_idx, to: items[items.length - 1].chapter_idx, items });
  }
  // 总步数在开跑前一次定死：分段 + 跨段筛查 + 最多 6 条回正文核对。
  // 旧实现拿到候选后再 totalSteps += n，进度条会先到 80% 再退回 50%。
  const candidateCap = 6;
  const totalSteps = chunks.length + (scope.length >= 6 ? 1 + candidateCap : 0);

  for (let ci = 0; ci < chunks.length; ci++) {
    if (ctx.signal.aborted) throw new Error("已停止");
    const chunk = chunks[ci];
    ctx.setProgress({
      message: `正在检测第 ${chunk.from}–${chunk.to} 章的连续性…`,
      done: ci,
      total: totalSteps,
      current: chunk.to,
    });

    // 摘要只做定位，正文节选才是判定依据：不许再只凭摘要报问题
    const text = chunk.items
      .map((c) => {
        const s = summaries.get(c.chapter_idx);
        const goal = outlines.get(c.chapter_idx);
        return [
          `【第${c.chapter_idx}章${c.title ? `《${c.title}》` : ""}】`,
          `章纲目标：${goal || "（无）"}`,
          s?.l2?.trim() ? `摘要（仅供定位，不能作为证据）：${s.l2}` : "",
          "正文（检测依据）：",
          auditText(c.content),
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n\n");

    let done = false;
    let lastError = "";
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      // 第三次换更短的正文节选：整段 3 章全量偶尔会把模型逼到输出超限、
      // schema 校验失败，缩到 2600 字通常能拿到一批问题，比整段放弃好。
      const body = attempt < 2 ? text : chunk.items
        .map((c) => {
          const goal = outlines.get(c.chapter_idx);
          return [`【第${c.chapter_idx}章${c.title ? `《${c.title}》` : ""}】`, `章纲目标：${goal || "（无）"}`, "正文（检测依据）：", auditText(c.content, 2600)]
            .filter(Boolean)
            .join("\n");
        })
        .join("\n\n");
      try {
        const { value } = await callJson({
          cfg,
          schema: batchSchema,
          stage: `audit.chunk.${chunk.from}-${chunk.to}`,
          maxTokens: 3000,
          temperature: 0.2,
          timeoutMs: 240_000,
          repairs: attempt === 0 ? 1 : 0,
          signal: ctx.signal,
          system: withCraft(SYSTEM_CHUNK),
          user: `${bookContext}\n\n以下是第 ${chunk.from}–${chunk.to} 章。请找出这些章节内部以及它们之间的连续性硬伤。每条问题都要引用正文原句作为证据。\n\n${body}`,
          onUsage: (u) => logUsage(db, projectId, `audit.chunk.${chunk.from}-${chunk.to}`, u),
        });
        for (const it of value.issues) {
          const chs = uniqChapters(it.chapters);
          // 分段模型只看到了本段正文，引用段外章节的“矛盾”没有证据支撑，直接丢掉
          if (!chs.length || !chs.every((n) => chunk.items.some((c) => c.chapter_idx === n))) continue;
          rawLlm++;
          llmIssues.push({ ...it, chapters: chs, source: "llm" });
        }
        done = true;
      } catch (e) {
        if (ctx.signal.aborted) throw new Error("已停止");
        lastError = (e as Error)?.message ?? "未知错误";
      }
    }
    // 重试后仍失败：计入覆盖率，而不是伪装成一条「问题」
    if (!done) {
      failedChunks += 1;
      if (failedRanges.length < 8) failedRanges.push(`${chunk.from}-${chunk.to}`);
      if (failedReasons.length < 3 && lastError) failedReasons.push(lastError.slice(0, 120));
    }
  }

  // 跨段线索：先用一句话摘要筛可疑章节对，再回正文逐条核对，避免摘要直接变成「问题」
  if (scope.length >= 6) {
    if (ctx.signal.aborted) throw new Error("已停止");
    ctx.setProgress({ message: "正在筛查跨段可疑线索…", done: chunks.length, total: totalSteps, current: to });    const lines = scope
      .map((c) => {
        const s = summaries.get(c.chapter_idx);
        return `第${c.chapter_idx}章：${s?.l1 || c.content.slice(0, 80).replace(/\n/g, " ")}`;
      })
      .join("\n");

    let candidates: { chapters: number[]; fact: string }[] = [];
    let screened = false;
    for (let attempt = 0; attempt < 2 && !screened; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          schema: candidateSchema,
          stage: `audit.global.${from}-${to}`,
          maxTokens: 1500,
          temperature: 0.1,
          timeoutMs: 240_000,
          repairs: attempt === 0 ? 1 : 0,
          signal: ctx.signal,
          system: withCraft(SYSTEM_GLOBAL),
          user: `${bookContext}\n\n以下是全书的章节摘要。请只列出值得回正文核对的跨章可疑事实对，不要直接下结论。\n\n${lines}`,
          onUsage: (u) => logUsage(db, projectId, `audit.global.${from}-${to}`, u),
        });
        const seen = new Set<string>();
        for (const c of value.candidates) {
          const chs = uniqChapters(c.chapters).filter((n) => scopeSet.has(n));
          if (chs.length < 2 || seen.has(chs.join(","))) continue;
          seen.add(chs.join(","));
          candidates.push({ chapters: chs, fact: c.fact });
          if (candidates.length >= 6) break;
        }
        screened = true;
      } catch (e) {
        if (ctx.signal.aborted) throw new Error("已停止");
      }
    }
    if (!screened) failedChunks += 1;

    // 多条线索合并成一次调用（每批最多 3 条），省掉重复的书籍上下文
    const VERIFY_BATCH = 3;
    for (let start = 0; start < candidates.length; start += VERIFY_BATCH) {
      if (ctx.signal.aborted) throw new Error("已停止");
      const group = candidates.slice(start, start + VERIFY_BATCH);
      ctx.setProgress({
        message: `正在回正文核对跨段线索（${start + 1}–${start + group.length}/${candidates.length}）…`,
        done: chunks.length + 1 + start,
        total: totalSteps,
        current: Math.max(...group.flatMap((c) => c.chapters)),
      });

      const text = group
        .map((cand) =>
          cand.chapters
            .map((n) => {
              const row = scope.find((c) => c.chapter_idx === n);
              return row ? `【第${n}章${row.title ? `《${row.title}》` : ""}】\n${auditText(row.content, 5000)}` : "";
            })
            .filter(Boolean)
            .join("\n\n"),
        )
        .filter(Boolean)
        .join("\n\n---\n\n");
      if (!text) continue;
      const list = group.map((c, i) => `线索${i + 1}：第${c.chapters.join("、")}章：${c.fact}`).join("\n");
      const stage = `audit.verify.${group.map((c) => c.chapters.join("-")).join("_")}`;

      let done = false;
      for (let attempt = 0; attempt < 2 && !done; attempt++) {
        try {
          const { value } = await callJson({
            cfg,
            schema: batchSchema,
            stage,
            maxTokens: 2600,
            temperature: 0.1,
            timeoutMs: 240_000,
            repairs: attempt === 0 ? 1 : 0,
            signal: ctx.signal,
            system: withCraft(SYSTEM_VERIFY_GLOBAL),
            user: [
              bookContext,
              `【待核对线索】\n${list}`,
              "下面是相关章节的正文节选。请逐条核对，只在原文能直接证明两边互斥时才报问题。",
              text,
            ].join("\n\n"),
            onUsage: (u) => logUsage(db, projectId, stage, u),
          });
          for (const it of value.issues) {
            llmIssues.push({
              ...it,
              chapters: uniqChapters(it.chapters),
              source: "llm",
            });
            rawLlm++;
          }
          done = true;
        } catch {
          if (ctx.signal.aborted) throw new Error("已停止");
        }
      }
      if (!done) failedChunks += 1;
    }
  }

  // 问题必须能落到正文原句上；找不到证据的直接丢弃
  const grounded = groundAuditIssues(projectId, [...local, ...llmIssues], db);
  const issues = dedupeAuditIssues(grounded.issues)
    .filter((i) => i.chapters.length > 0 || i.source === "local")
    .sort(auditIssueOrder);

  const previous = opts.persist === false ? null : comparableReport(getAuditReport(projectId, db), "full");

  const report: AuditReport = {
    createdAt: now(),
    range: { from, to },
    stats: {
      chapters: scope.length,
      words: scope.reduce((sum, c) => sum + c.word_count, 0),
      outlines: scope.filter((c) => outlines.has(c.chapter_idx)).length,
      summaries: scope.filter((c) => summaries.has(c.chapter_idx)).length,
      failedChunks,
      failedRanges: failedRanges.length ? failedRanges : undefined,
      unverified: grounded.unverified,
      rawLlm,
    },
    summary: {
      errors: issues.filter((i) => i.severity === "error").length,
      warnings: issues.filter((i) => i.severity === "warn").length,
      infos: issues.filter((i) => i.severity === "info").length,
    },
    issues,
    diff: previous ? diffAuditIssues(previous.issues, issues) : null,
  };

  if (opts.persist !== false) saveAuditReport(projectId, report, db);
  ctx.setProgress({
    message: `检测完成：${report.summary.errors} 个错误 / ${report.summary.warnings} 个警告${
      grounded.unverified > 0 ? `（已过滤 ${grounded.unverified} 条无原文依据）` : ""
    }${failedChunks > 0 ? `（${failedChunks} 个分段失败）` : ""}`,
    done: totalSteps,
    total: totalSteps,
  });
  return report;
}
