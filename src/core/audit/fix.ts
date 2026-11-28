import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { reviseChapter } from "../chapters/revise.ts";
import { summarizeChapter } from "../chapters/summary.ts";
import { requireLlm } from "../config/store.ts";
import { chat } from "../llm/client.ts";
import { callJson } from "../llm/callJson.ts";
import { LlmError } from "../llm/errors.ts";
import { now, ulid } from "../util/id.ts";
import { countCjk } from "../quality/metrics.ts";
import { cleanChapterText } from "../chapters/write.ts";
import { renderStateBlock } from "../state/state.ts";
import { listFacts } from "../continuity/facts.ts";
import { verifyContinuity } from "../continuity/verify.ts";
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
import { rejectionFeedback } from "./locate.ts";
import { editNumbers } from "./numericEdit.ts";
import { fixIssueBySentence } from "./sentenceFix.ts";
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


/** 传输层抖动（502/超时/限流）不该算「修不了」：可重试错误自动重来，最多 3 次 */
async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const retryable = e instanceof LlmError && e.retryable;
      if (!retryable || i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw last;
}

const verifySchema = z.object({
  resolved: z.boolean(),
  note: z.string().max(240).optional(),
  newIssues: z.array(auditIssueSchema).max(3).optional(),
});

/** 能自动修的类型：模型审校 / 规则层发现、能落到原文、且已定位章节的矛盾；结构性问题保留给人工 */
export function isFixable(issue: AuditIssue): boolean {
  if (issue.type === "截断") return issue.chapters.length > 0;
  return (
    (issue.source === "llm" || issue.source === "rule" || issue.source === "manual") &&
    issue.chapters.length > 0 &&
    Array.isArray(issue.evidence) &&
    issue.evidence.length > 0
  );
}

const TAIL_CLOSED = /[。！？…”’」』）)\]】]$/;

/**
 * 截断章不是「矛盾」，不能靠替换句修复：让模型从断点续写最后一段并收束。
 * 只追加、不改前文；写 chapter_version 可回滚。
 */
async function completeTruncatedChapter(
  projectId: string,
  issue: AuditIssue,
  ctx: FixContext,
  db: Db,
): Promise<{ ok: boolean; note: string }> {
  const idx = Math.max(...issue.chapters);
  const row = db
    .prepare(`SELECT id, content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, idx) as unknown as { id: string; content: string } | undefined;
  if (!row) return { ok: false, note: "章节不存在" };
  if (TAIL_CLOSED.test(row.content.trim())) return { ok: true, note: "结尾已经完整，无需补写" };

  const cfg = requireLlm(db);
  let add = "";
  try {
    const r = await chat(cfg, {
      messages: [
        {
          role: "system",
          content:
            "你是修稿编辑。用户会给你一章的结尾片段，它在半句话处断了。你只做一件事：从断点接着写完这一章的最后 150–400 字，" +
            "让情节落到一个明确的本章收束点，最后一句必须以句号或问号结束。不要重复已写内容，不要总结，不要写章节标题或「本章完」。",
        },
        {
          role: "user",
          content: `【正文结尾】\n${row.content.slice(-1500)}\n\n请从断点继续写，直接输出续写正文。`,
        },
      ],
      temperature: 0.6,
      maxTokens: 1200,
      timeoutMs: 120_000,
      stage: `chapter.complete.${idx}`,
      signal: ctx.signal,
    });
    add = cleanChapterText(r.text, projectId);
  } catch (err) {
    return { ok: false, note: `补写失败：${(err as Error).message.slice(0, 80)}` };
  }

  const next = `${row.content}\n\n${add}`;
  if (countCjk(add) < 30) return { ok: false, note: `补写内容过短（${countCjk(add)} 字）` };
  if (!TAIL_CLOSED.test(next.trim())) return { ok: false, note: "补写后结尾仍没有收束标点" };

  const version =
    ((db.prepare(`SELECT max(version) AS v FROM chapter_version WHERE chapter_id = ?`).get(row.id) as unknown as {
      v: number | null;
    })?.v ?? 0) + 1;
  const wordCount = countCjk(next);
  db.prepare(
    `UPDATE chapter SET content = ?, word_count = ?, status = 'needs_review', current_version = ?, updated_at = ? WHERE id = ?`,
  ).run(next, wordCount, version, now(), row.id);
  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, 'repair', '补完截断结尾', ?)`,
  ).run(ulid(), row.id, version, next, wordCount, now());
  await summarizeChapter(projectId, idx, db).catch(() => null);
  return { ok: true, note: `补写 ${countCjk(add)} 字，结尾已收束（${wordCount} 字）` };
}

/** 复核模型：设置里可选一个与写作模型不同的模型，做独立验证（L3） */
function verifyCfg(db: Db, cfg: ReturnType<typeof requireLlm>): { cfg: ReturnType<typeof requireLlm>; model?: string } {
  try {
    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'verify_model'`).get() as
      | { value_json?: string }
      | undefined;
    const raw = row?.value_json ? JSON.parse(row.value_json) : "";
    const model = typeof raw === "string" ? raw.trim() : String((raw as { model?: string })?.model ?? "").trim();
    if (!model || model === cfg.model) return { cfg };
    return { cfg: { ...cfg, model, stageModels: {} }, model };
  } catch {
    return { cfg };
  }
}

/**
 * 跨章太多、或标题就指向结构问题（重复叙事/顺序/视角）的，最小补丁修不干净，
 * 直接转「整章重写」由用户确认，避免自动改出一堆新问题。
 */
const NUM_KEY_RE = /积分|余额|寿命|融合度|倒计时|清醒度|意识稳定|完整度|污染率|修正值|阶位|等级/;

function numericKeyOfIssue(issue: AuditIssue): string | null {
  return NUM_KEY_RE.exec(`${issue.type} ${issue.description} ${issue.suggestion ?? ""}`)?.[0] ?? null;
}

function valuesNearKey(text: string, key: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`${key}[：:]?\\s*(-?\\d[\\d,]*(?:\\.\\d+)?)`, "g");
  for (const m of text.matchAll(re)) out.push(m[1].replace(/,/g, ""));
  return out;
}

/**
 * 规则层复核：这条数值矛盾涉及的章节里，「同一个键」现在是否只剩一个值、且与最早证据一致。
 * 复检模型偶尔会以「措辞变了/只统一了一处」为由判未解决，实际数值链已经对齐；这里用可验证的规则兜底。
 */
function numericConflictGone(issue: AuditIssue, db: Db, projectId: string): boolean {
  const key = numericKeyOfIssue(issue);
  if (!key) return false;
  const chapters = [...new Set(issue.chapters)].slice(0, 8);
  if (!chapters.length) return false;
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx IN (${chapters.map(() => "?").join(",")})`,
    )
    .all(projectId, ...chapters) as unknown as { chapter_idx: number; content: string }[];
  if (!rows.length) return false;
  const values = new Set<string>();
  for (const r of rows) for (const v of valuesNearKey(r.content, key)) values.add(v);
  if (values.size !== 1) return false;
  const earliest = [...(issue.evidence ?? [])].sort((a, b) => a.chapter - b.chapter)[0];
  const baseline = earliest ? valuesNearKey(earliest.quote, key) : [];
  return baseline.length === 0 || values.has(baseline[0]);
}

export function needsFullRewrite(issue: AuditIssue): boolean {
  // 定点替换现在允许整句/整段（≤600 字）并补衔接句，2–4 章的剧情问题也先让模型试；
  // 只有牵涉章节太多、补丁无法收敛时才转人工
  return issueScope(issue).chapters.length > 4;
}

/**
 * 检测描述里常提到第三、四章（如「第24章又写她记得…」），但 chapters 只列了 22、23。
 * 补丁如果看不到第 24 章，就只能空手而归；把描述/建议里出现的章号并进修复范围。
 */
export function issueScope(issue: AuditIssue): AuditIssue {
  const text = `${issue.description} ${issue.suggestion ?? ""}`;
  const extra = new Set<number>();
  for (const m of text.matchAll(/第\s*(\d{1,4})\s*章/g)) extra.add(Number(m[1]));
  if (extra.size === 0) return issue;
  const chapters = [...new Set([...issue.chapters, ...extra])].sort((a, b) => a - b);
  if (chapters.length === issue.chapters.length) return issue;
  return { ...issue, chapters };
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

  // 作者已锁定的事实（L2 一次选边）：数值/物品状态以它为准，修复不得再猜
  let factText = "";
  try {
    const facts = listFacts(projectId, db).slice(0, 16);
    if (facts.length) {
      factText = facts
        .map((f) => {
          const v = typeof f.value === "string" ? f.value : JSON.stringify(f.value);
          return `- ${f.kind === "number" ? "数值" : f.kind === "countdown" ? "倒计时" : f.kind === "item" ? "物品" : f.kind === "rank" ? "阶位" : "地点"}「${f.key}」= ${v}（以第 ${f.chapterIdx} 章为准）`;
        })
        .join("\n");
    }
  } catch {
    /* 事实读取失败不影响修复 */
  }

  return [
    "以下是全文检测发现的具体矛盾，必须在本章内修掉：",
    ...lines,
    relatedText ? `\n【相关章节原文（问题直接涉及）】\n${relatedText}` : "",
    historyText ? `\n【同类指标历史（自动检索，用于定基准）】\n${historyText}` : "",
    stateText ? `\n【当前状态基线（状态卡抽取，数值/物品以这里为准）】\n${stateText}` : "",
    factText ? `\n【作者已锁定的事实（最高优先级，必须遵守）】\n${factText}` : "",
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
export async function verifySingleIssue(
  projectId: string,
  issue: AuditIssue,
  target: number,
  db: Db,
  signal: AbortSignal,
  patched?: { chapter: number; find: string; replace: string }[],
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

  const baseCfg = requireLlm(db);
  const { cfg, model: verifyModel } = verifyCfg(db, baseCfg);
  const stage = verifyModel ? `audit.verify2.${target}` : `audit.verify.${target}`;
  try {
    const { value } = await callJson({
      cfg,
      schema: verifySchema,
      stage,
      maxTokens: 1200,
      temperature: 0.1,
      timeoutMs: 120_000,
      repairs: 1,
      signal,
      system: [
        "你是连续性审校。用户给你一条已发现的矛盾和修订后的章节，判断这条矛盾是否已经解决。",
        "只有仍然存在明确互斥的事实时才判 resolved=false；措辞变化、详略变化不算未解决。",
        "如果【本次修改】已经把冲突的那一处改成与基准一致（同一个数值键/名称/颜色/来源现在写成同一个值），而正文里再没有别处保留旧值，就必须判 resolved=true——不要以「解释不够充分」「细节还可以更完整」为理由判未解决。",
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
        patched?.length
          ? `\n【本次修改】（逐条列出，用于判断矛盾是否真的消除）\n${patched
              .slice(0, 6)
              .map((p) => `第${p.chapter}章：「${p.find}」 → 「${p.replace}」`)
              .join("\n")}`
          : "",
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
        ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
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

/** 规则层兜底：数值类补丁不得把余额/积分写成负数（证据里本来就是这个负数时除外） */
function introducedHardConflict(res: ApplyPatchesResult, issue?: AuditIssue): boolean {
  const re = /(?:积分|余额|寿命|融合度|清醒度|意识稳定|完整度|污染率|修正值)[^。\n]{0,12}?-\d/;
  const allowed = new Set<string>();
  for (const e of issue?.evidence ?? []) {
    for (const m of e.quote.matchAll(/-(\d+(?:\.\d+)?)/g)) allowed.add(m[1]);
  }
  return res.applied.some((p) => {
    if (!re.test(p.replace)) return false;
    if (allowed.size === 0) return true;
    const negs = [...p.replace.matchAll(/-(\d+(?:\.\d+)?)/g)].map((m) => m[1]);
    return negs.some((n) => !allowed.has(n));
  });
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

export interface RuleFixResult {
  done: number;
  failed: number;
  skipped: number;
  notes: { type: string; note: string }[];
  remaining: { type: string; description: string }[];
}

/**
 * 章节页「规则自检 → 一键修复」：只处理本章的确定性规则冲突，
 * 走与批量修复相同的 定位→打补丁→复检→失败回滚 流程，不整章重写。
 */
export async function fixChapterRuleIssues(
  projectId: string,
  chapterIdx: number,
  ctx: FixContext,
  db: Db = ensureMigrated(),
): Promise<RuleFixResult> {
  const collect = () =>
    verifyContinuity(projectId, db, { from: chapterIdx, to: chapterIdx }).filter(
      (i) => i.severity === "error" && i.chapters.includes(chapterIdx),
    );

  const rules = collect();
  let done = 0;
  let failed = 0;
  let skipped = 0;
  const notes: { type: string; note: string }[] = [];

  for (const issue of rules) {
    if (ctx.signal.aborted) throw new Error("已停止");
    if (!isFixable(issue)) {
      skipped += 1;
      notes.push({ type: issue.type, note: "没有原文证据，转人工" });
      continue;
    }
    const authority = /能力|物品|设定|时间线/.test(issue.type)
      ? renderStateBlock(projectId, chapterIdx, db)
      : "";
    const numeric = /积分|余额|寿命|融合度|倒计时|清醒度|意识稳定|完整度|污染率|修正值|阶位|等级/.test(
      `${issue.type} ${issue.description}`,
    );

    let res: ApplyPatchesResult | null = null;
    try {
      if (numeric) {
        const r = await editNumbers(projectId, issue, db, { signal: ctx.signal, authorityBlock: authority });
        res = r.result;
        if (!res || res.applied.length === 0) {
          const s2 = await fixIssueBySentence(projectId, issue, db, {
            signal: ctx.signal,
            authorityBlock: authority,
            feedback: r.note,
          });
          if (s2.result?.applied.length) res = s2.result;
        }
      } else {
        const p2 = await proposePatches(projectId, issue, db, { signal: ctx.signal, authorityBlock: authority });
        if (p2.patches.length) {
          res = await applyPatches(projectId, p2.patches, db, { note: "规则冲突修复" });
        }
        if (!res || res.applied.length === 0) {
          const s2 = await fixIssueBySentence(projectId, issue, db, {
            signal: ctx.signal,
            authorityBlock: authority,
            feedback: p2.note,
          });
          if (s2.result?.applied.length) res = s2.result;
        }
      }
    } catch (e) {
      failed += 1;
      notes.push({ type: issue.type, note: (e as Error).message });
      continue;
    }

    if (!res || res.applied.length === 0) {
      failed += 1;
      notes.push({ type: issue.type, note: "定位失败，转人工" });
      continue;
    }

    // 规则问题用「重跑规则」判定是否解决：确定性、0 调用，也不会因为补丁新增的句子被模型误判
    if (introducedHardConflict(res, issue)) {
      restoreChapters(projectId, res, db);
      failed += 1;
      notes.push({ type: issue.type, note: "补丁把数值改成了负数，已回滚" });
      continue;
    }
    const still = collect().some(
      (r) => r.type === issue.type && r.chapters.some((c) => issue.chapters.includes(c)),
    );
    if (still) {
      restoreChapters(projectId, res, db);
      failed += 1;
      notes.push({ type: issue.type, note: "规则复检仍有同类冲突，已回滚" });
      continue;
    }
    done += 1;
    notes.push({ type: issue.type, note: "规则复检通过" });
    try {
      await summarizeChapter(projectId, chapterIdx, db);
    } catch {
      /* 摘要失败不影响修复结果 */
    }
  }

  const remaining = collect().map((i) => ({ type: i.type, description: i.description }));
  return { done, failed, skipped, notes, remaining };
}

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

    // 截断章：不适用证据/替换逻辑，直接补完结尾
    if (issue.type === "截断") {
      publish(`正在补写截断章第 ${issue.chapters[0]} 章…`);
      const r = await completeTruncatedChapter(projectId, issue, ctx, db);
      if (r.ok) {
        queue[qp].status = "done";
        queue[qp].note = r.note;
        done += 1;
        issues = issues.filter((x) => (issue.id ? x.id !== issue.id : x !== issue));
        fixed.push({
          chapterIdx: Math.max(...issue.chapters),
          beforeWordCount: 0,
          wordCount: 0,
          issueCount: 1,
        });
      } else {
        queue[qp].status = "failed";
        queue[qp].note = r.note;
        failed += 1;
      }
      doneCount += 1;
      publish(`${r.ok ? "已补完" : "补写失败"}：${label}${r.note ? `（${r.note}）` : ""}`);
      saveAuditReport(projectId, finalizeReport(report, issues), db);
      continue;
    }

    // 之前的问题可能已经改动了同一章：原文变了就不再用过期证据去改
    if (!issueEvidenceStillValid(projectId, issue, db)) {
      queue[qp].status = "skipped";
      queue[qp].note = "原文已变化，跳过";
      skipped += 1;
      doneCount += 1;
      publish(`跳过（原文已变化）：${label}`);
      continue;
    }

    const scope = issueScope(issue);
    if (needsFullRewrite(scope)) {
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
      // 数值/物品类问题把状态卡作为权威基线一起给模型，减少「两边都改」或改错侧
      const authority =
        /能力|物品|设定|时间线/.test(scope.type) && scope.chapters.length > 0
          ? renderStateBlock(projectId, Math.max(...scope.chapters), db)
          : "";
      const numeric = /积分|余额|寿命|融合度|倒计时|清醒度|意识稳定|完整度|污染率|修正值|阶位|等级/.test(
        `${scope.type} ${scope.description}`,
      );

      if (numeric) {
        // 数值类：模型只回答「第几号句的数字改成多少」，定位由程序完成
        const r = await withRetry(() => editNumbers(projectId, scope, db, { signal: ctx.signal, authorityBlock: authority }));
        res = r.result;
        if (!res || res.applied.length === 0) {
          const s = await withRetry(() => fixIssueBySentence(projectId, scope, db, {
            signal: ctx.signal,
            authorityBlock: authority,
            feedback: r.note,
          }));
          if (s.result?.applied.length) res = s.result;
        }
      } else {
        let proposal = await withRetry(() => proposePatches(projectId, scope, db, { signal: ctx.signal, authorityBlock: authority }));
        if (proposal.patches.length === 0 && !ctx.signal.aborted) {
          // 一次反馈重试：把「没有可改片段」当成一种反馈
          proposal = await proposePatches(projectId, scope, db, {
            signal: ctx.signal,
            authorityBlock: authority,
            feedback:
              (proposal.note ? `上次说明：${proposal.note}\n` : "") +
              "请优先把证据原句（或它所在的整句/整行）当作 find，只改其中错误的一侧；若确实必须补写，就改写包含该事实的整句并补一两句衔接。",
          });
        }
        if (proposal.patches.length) {
          res = applyPatches(projectId, proposal.patches, db);
          if (res.applied.length === 0) {
            const rows = db
              .prepare(
                `SELECT chapter_idx, content FROM chapter
                  WHERE project_id = ? AND chapter_idx IN (${[...new Set(scope.chapters)].map(() => "?").join(",")})`,
              )
              .all(projectId, ...[...new Set(scope.chapters)].map(Number)) as unknown as {
              chapter_idx: number;
              content: string;
            }[];
            const why = rejectionFeedback(rows, res.rejected);
            const retry = await proposePatches(projectId, scope, db, {
              signal: ctx.signal,
              authorityBlock: authority,
              feedback: why,
            });
            if (retry.patches.length) res = applyPatches(projectId, retry.patches, db);
            if (!res || res.applied.length === 0) {
              // 定点替换定位失败 → 句子级兜底：程序切句，模型只选编号
              const s = await withRetry(() => fixIssueBySentence(projectId, scope, db, {
                signal: ctx.signal,
                authorityBlock: authority,
                feedback: why,
              }));
              if (s.result?.applied.length) res = s.result;
            }
          }
        } else {
          // 模型没给出 find/replace：直接走句子级（它只回答编号，不受复制误差影响）
          const s = await withRetry(() => fixIssueBySentence(projectId, scope, db, {
            signal: ctx.signal,
            authorityBlock: authority,
            feedback: proposal.note,
          }));
          if (s.result?.applied.length) res = s.result;
        }
      }

      if (!res || res.applied.length === 0) {
        queue[qp].status = "needsRewrite";
        queue[qp].note = "模型未能定位到可改的句子";
        needsRewrite += 1;
        doneCount += 1;
        publish(`定位失败，转人工：${label}`);
        continue;
      }

      // L3 规则兜底：补丁把积分/余额改成了负数这类硬冲突，直接回滚，不等复检模型
      if (process.env.FIX_DEBUG) {
        console.error("[FIX_DEBUG] hardConflict=" + JSON.stringify(res.applied.map((a) => ({ ch: a.chapter, replace: a.replace }))));
      }
      if (introducedHardConflict(res, issue)) {
        restoreChapters(projectId, res, db);
        queue[qp].status = "failed";
        queue[qp].note = "补丁把数值改成了负数，已回滚";
        failed += 1;
        doneCount += 1;
        publish(`已回滚：${label}`);
        continue;
      }

      const applied = res.applied;
      const target = Math.max(...applied.map((p) => p.chapter));
      const verdict = await withRetry(() => verifySingleIssue(projectId, issue, target, db, ctx.signal, applied));
      if (verdict.newIssues.some((n) => evidenceIntroducedByPatch(res!, n))) {
        restoreChapters(projectId, res, db);
        queue[qp].status = "failed";
        queue[qp].note = "补丁引入新矛盾，已回滚";
        failed += 1;
        doneCount += 1;
        publish(`已回滚：${label}`);
        continue;
      }

      if (process.env.FIX_DEBUG) {
        console.error("[FIX_DEBUG] patches=" + JSON.stringify(res.applied.map((a) => ({ ch: a.chapter, find: a.find, replace: a.replace }))));
        console.error("[FIX_DEBUG] verdict=" + JSON.stringify({ resolved: verdict.resolved, note: verdict.note, newIssues: verdict.newIssues.map((n) => n.description) }));
      }
      const rulesOk = !verdict.resolved && numericConflictGone(scope, db, projectId);
      if (verdict.resolved || rulesOk) {
        if (rulesOk) verdict.note = `数值序列已对齐（规则复核）：${verdict.note ?? ""}`.slice(0, 140);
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
      if (process.env.FIX_DEBUG) console.error("[FIX_DEBUG] caught=" + ((e as Error).stack ?? String(e)));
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
  const verdict = await withRetry(() => verifySingleIssue(projectId, issue, target, db, ctx.signal));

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
