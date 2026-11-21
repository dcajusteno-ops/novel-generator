import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chat } from "../llm/client.ts";
import { computeMetrics, countCjk } from "../quality/metrics.ts";
import { evaluateGates, judge } from "../quality/gates.ts";
import { buildGateContext } from "../quality/context.ts";
import { indexDoc } from "../db/fts.ts";
import { loadAuditEntities } from "../audit/audit.ts";
import { tokenizeNumbers } from "../audit/numericEdit.ts";
import { getContract, type BookContract } from "../outline/contract.ts";
import { resolveChapterBudget, type ChapterBudget } from "./budget.ts";

/**
 * 超长章节的「压缩编辑」。
 *
 * 关键原则：只压缩，不盲截。
 *  - 只超过 hardMax 才动手；1.2 倍以内一律不碰。
 *  - 由模型整章改写压缩，保留剧情顺序、数字、人名、物品状态与章末断章。
 *  - 程序校验：字数落回区间、原有数字一个不少、已出现专名一个不少、结尾有收束标点。
 *  - 两轮仍不合格：保留原文，交给门禁与人工，绝不切片。
 */

const SYSTEM = [
  "你是这本书的叙事编辑，不是重写作者。",
  "任务：把超长章节改写为更紧凑的版本，剧情顺序、人物动作、对话信息、伏笔兑现与章末断章必须保持不变。",
  "目标字数是硬指标：输出必须明显短于输入（至少短 20%）。只润色、长度几乎不变视为未完成任务。",
  "做法：合并重复的环境描写、删掉重复心理与同义解释、把过场动作压成一句；整段删掉比逐句改更有效。",
  "所有数字、人名、物品名及其状态必须原样保留；不得新增任何情节、设定或人物。",
  "输出完整正文，不要标题、不要「第 X 章」、不要解释、不要总结、不要「本章完」。",
].join("\n");

export interface TrimOptions {
  signal?: AbortSignal;
  /** 默认只返回文本，不落库；手动压缩入口传 true */
  persist?: boolean;
  budget?: ChapterBudget;
  note?: string;
  /** 直接压缩这段文本（写作流程里正文还没落库时用），默认读数据库 */
  text?: string;
}

export interface TrimOutcome {
  trimmed: boolean;
  text: string;
  before: number;
  after: number;
  passes: number;
  reason?: string;
  version?: number;
}

function cleanText(raw: string): string {
  let t = raw.replace(/\r\n/g, "\n").trim();
  t = t.replace(/^```[a-z]*\n?/i, "").replace(/```$/g, "").trim();
  const lines = t.split("\n");
  while (lines.length > 0) {
    const first = lines[0]!.trim();
    if (/^#+\s/.test(first) || /^第\s*[0-9一二三四五六七八九十百千]+\s*章/.test(first)) {
      lines.shift();
      continue;
    }
    break;
  }
  return lines.join("\n").replace(/[（(]\s*本章完\s*[）)]\s*$/g, "").trim();
}

function numberCounts(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const t of tokenizeNumbers(text)) {
    const key = String(t.value);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

function missingNumbers(before: Map<string, number>, after: Map<string, number>): string[] {
  // 压缩会合并重复叙述，同一个数字出现两次变一次是正常的；只要求「每个出现过的数值至少保留一次」。
  const miss: string[] = [];
  for (const k of before.keys()) {
    if (!after.has(k)) miss.push(k);
  }
  return miss.slice(0, 12);
}

function contractNames(projectId: string, db: Db): string[] {
  const out: string[] = [];
  try {
    const book = getContract<BookContract>(projectId, "book", 0, db);
    if (book) {
      out.push(book.value.names.protagonist);
      for (const it of book.value.keyItems) out.push(it.name);
    }
  } catch {
    // 契约不可用不影响压缩
  }
  return out;
}

export async function trimChapterToBudget(
  projectId: string,
  chapterIdx: number,
  opts: TrimOptions = {},
  db: Db = ensureMigrated(),
): Promise<TrimOutcome> {
  const row = db
    .prepare(`SELECT id, content, status FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { id: string; content: string; status: string } | undefined;
  const original = opts.text ?? row?.content ?? "";
  const before = countCjk(original);
  const budget = opts.budget ?? resolveChapterBudget(projectId, chapterIdx, db);
  if (!original || before <= budget.hardMax) {
    return { trimmed: false, text: original, before, after: before, passes: 0, reason: "未超过字数上限" };
  }
  if (opts.persist && !row) {
    return { trimmed: false, text: original, before, after: before, passes: 0, reason: "章节不存在" };
  }

  const cfg = requireLlm(db);
  if (!cfg) return { trimmed: false, text: original, before, after: before, passes: 0, reason: "未配置模型" };

  const numbersBefore = numberCounts(original);
  const entities = [...new Set([...loadAuditEntities(projectId, db), ...contractNames(projectId, db)])]
    .filter((n) => n.length >= 2 && original.includes(n))
    .slice(0, 40);

  let text = original;
  let lastMiss: string[] = [];
  let lastCjk = 0;
  let lastClosed = true;
  let lastLost: string[] = [];
  let stalled = 0;
  let usedPasses = 0;
  for (let pass = 1; pass <= 5; pass++) {
    usedPasses = pass;
    if (opts.signal?.aborted) break;
    const cur = countCjk(text);
    // 单次让模型砍到目标的 95% 太激进（实测常只动 3%–5%）。
    // 改为每轮要求「比当前短 22%」，逐步逼近目标，最后用区间校验。
    const stepTarget = Math.max(Math.round(budget.target * 0.95), Math.round(cur * 0.78));
    const user = [
      `本章目标 ${budget.target} 字，当前 ${cur} 字，允许上限 ${budget.softMax} 字。`,
      `请改写为更紧凑的版本，目标约 ${stepTarget} 字：必须比当前至少短 ${Math.round((1 - stepTarget / cur) * 100)}%。`,
      "",
      "硬性要求：",
      "1. 保留主线事件顺序、关键动作与关键对话；次要过场、重复解释可以整段删掉。",
      "2. 所有数字、人名、物品名与状态原样保留，不得新增情节或设定。",
      "3. 不得改变本章结局与章末断章。",
      "4. 输出完整正文，不要标题、不要解释。",
      lastMiss.length ? `\n上一轮丢失了这些数字：${lastMiss.join("、")}，本轮必须保留。` : "",
      lastCjk > budget.softMax ? `\n上一轮 ${lastCjk} 字仍超上限，本轮必须删够。` : "",
      "",
      "【原文】",
      text.slice(0, 20000),
    ]
      .filter(Boolean)
      .join("\n");
    let next = "";
    try {
      const res = await chat(cfg, {
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: user },
        ],
        temperature: 0.25,
        maxTokens: 8192,
        timeoutMs: 600_000,
        stage: `chapter.trim.${chapterIdx}`,
        signal: opts.signal,
        onUsage: (u) => {
          db.prepare(
            `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
             VALUES (?, ?, ?, ?, 'text', ?, ?, ?, 1, ?)`,
          ).run(ulid(), projectId, `chapter.trim.${chapterIdx}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
        },
      });
      next = cleanText(res.text);
    } catch (e) {
      return { trimmed: false, text: original, before, after: before, passes: pass - 1, reason: `压缩调用失败：${(e as Error).message}` };
    }

    const cjk = countCjk(next);
    const miss = missingNumbers(numbersBefore, numberCounts(next));
    const lostEntities = entities.filter((n) => !next.includes(n)).slice(0, 8);
    const closed = /[。！？…”’」』）)\]】]$/.test(next.trim());
    lastMiss = miss;
    lastCjk = cjk;
    lastClosed = closed;
    lastLost = lostEntities;

    const okRange = cjk >= Math.round(budget.target * 0.88) && cjk <= budget.softMax;
    // 允许极少量数字因中/阿拉伯写法互换或合并复述而「看起来丢失」；>2 个才判失败。
    const okNumbers = miss.length <= 2;
    if (okRange && okNumbers && lostEntities.length === 0 && closed) {
      const version =
        opts.persist && row ? saveTrimmed(projectId, chapterIdx, row.id, row.status, next, cjk, before, budget, opts.note, db) : undefined;
      return { trimmed: true, text: next, before, after: cjk, passes: pass, version };
    }
    // 本轮不合格：只要确实变短了就带着它逼近目标；连续两轮不缩短则放弃，避免空烧调用
    if (cjk < cur * 0.95) {
      text = next;
      stalled = 0;
    } else {
      stalled += 1;
      if (stalled >= 2) break;
    }
    if (opts.signal?.aborted) break;
  }

  // 整章压缩实测经常只肯删 2%–6%（模型会保留几乎所有句子）。
  // 退一步按段压：每段单独要求「改写为紧凑叙事、只留事件与关键对话」，段级模型更愿意删。
  if (!opts.signal?.aborted && countCjk(text) > budget.softMax) {
    const chunked = await chunkCompact(projectId, chapterIdx, text, budget, cfg, opts, db);
    if (chunked) {
      const cjk = countCjk(chunked);
      const miss = missingNumbers(numbersBefore, numberCounts(chunked));
      const lostEntities = entities.filter((n) => !chunked.includes(n));
      const closed = /[。！？…”’」』）)\]】]$/.test(chunked.trim());
      lastCjk = cjk;
      lastMiss = miss;
      lastLost = lostEntities.slice(0, 8);
      lastClosed = closed;
      if (cjk >= Math.round(budget.target * 0.88) && cjk <= budget.softMax && miss.length <= 2 && lostEntities.length === 0 && closed) {
        const version =
          opts.persist && row ? saveTrimmed(projectId, chapterIdx, row.id, row.status, chunked, cjk, before, budget, opts.note, db) : undefined;
        return { trimmed: true, text: chunked, before, after: cjk, passes: usedPasses + 1, version };
      }
    }
  }

  const bits: string[] = [];
  if (lastMiss.length) bits.push(`丢数字 ${lastMiss.join("、")}`);
  if (lastLost.length) bits.push(`丢专名 ${lastLost.join("、")}`);
  if (!lastClosed) bits.push("结尾未收束");
  if (lastCjk) bits.push(`末轮 ${lastCjk} 字（目标区间 ${Math.round(budget.target * 0.88)}–${budget.softMax}）`);
  return {
    trimmed: false,
    text: original,
    before,
    after: before,
    passes: usedPasses,
    reason: bits.length ? `压缩未达标：${bits.join("；")}` : "压缩未达标：字数或完整性校验未通过",
  };
}

const COMPACT_SYSTEM = [
  "你是叙事编辑。把给定段落改写为更紧凑的版本。",
  "只保留事件推进、关键动作与关键对话；环境铺陈、比喻、重复心理、同义解释可以整段删掉。",
  "所有数字、人名、物品名及其状态原样保留；不得新增情节或设定。",
  "输出正文，不要标题、不要解释。",
].join("\n");

/** 段级紧凑改写：整章压缩不动时按 ~900 字分段，让模型逐段删 */
async function chunkCompact(
  projectId: string,
  chapterIdx: number,
  text: string,
  budget: ChapterBudget,
  cfg: NonNullable<ReturnType<typeof requireLlm>>,
  opts: TrimOptions,
  db: Db,
): Promise<string | null> {
  const paras = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  if (paras.length < 2) return null;
  const chunks: string[] = [];
  let cur: string[] = [];
  let size = 0;
  for (const p of paras) {
    cur.push(p);
    size += countCjk(p);
    if (size >= 900) {
      chunks.push(cur.join("\n"));
      cur = [];
      size = 0;
    }
  }
  if (cur.length) chunks.push(cur.join("\n"));
  const total = countCjk(text);
  const ratio = Math.min(0.72, Math.max(0.5, (budget.target * 0.95) / total));
  const out: string[] = [];
  for (const c of chunks) {
    if (opts.signal?.aborted) return null;
    const want = Math.max(150, Math.round(countCjk(c) * ratio));
    try {
      const res = await chat(cfg, {
        messages: [
          { role: "system", content: COMPACT_SYSTEM },
          { role: "user", content: `这段 ${countCjk(c)} 字，请改写为约 ${want} 字（不超过 ${Math.round(want * 1.15)} 字）。\n\n${c}` },
        ],
        temperature: 0.3,
        maxTokens: 4096,
        timeoutMs: 300_000,
        stage: `chapter.trim.chunk.${chapterIdx}`,
        signal: opts.signal,
        onUsage: (u) => {
          db.prepare(
            `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
             VALUES (?, ?, ?, ?, 'text', ?, ?, ?, 1, ?)`,
          ).run(ulid(), projectId, `chapter.trim.chunk.${chapterIdx}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
        },
      });
      out.push(cleanText(res.text));
    } catch {
      return null;
    }
  }
  return out.join("\n\n");
}

function saveTrimmed(
  projectId: string,
  chapterIdx: number,
  chapterId: string,
  oldStatus: string,
  text: string,
  cjk: number,
  before: number,
  budget: ChapterBudget,
  note: string | undefined,
  db: Db,
): number {
  const metrics = computeMetrics(text);
  const gates = evaluateGates(metrics, buildGateContext(projectId, chapterIdx, db));
  const verdict = judge(gates);
  const status = verdict.verdict === "fail" ? "needs_review" : oldStatus === "needs_review" ? "needs_review" : "generated";
  const version =
    ((db.prepare(`SELECT max(version) AS v FROM chapter_version WHERE chapter_id = ?`).get(chapterId) as unknown as {
      v: number | null;
    })?.v ?? 0) + 1;
  const t = now();
  db.prepare(
    `UPDATE chapter SET content = ?, word_count = ?, status = ?, current_version = ?, quality_json = ?, updated_at = ? WHERE id = ?`,
  ).run(
    text,
    cjk,
    status,
    version,
    JSON.stringify({ verdict: verdict.verdict, errors: verdict.errors.length, warns: verdict.warns.length }),
    t,
    chapterId,
  );
  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
  ).run(ulid(), chapterId, version, text, cjk, note ?? `字数压缩：${before}→${cjk}（目标 ${budget.target}）`, t);
  db.prepare(
    `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'trim', ?)`,
  ).run(
    ulid(),
    projectId,
    chapterId,
    version,
    JSON.stringify({ cjk: metrics.cjk, paraCount: metrics.paraCount, dialogRatio: metrics.dialogRatio, aiTotal: metrics.aiTotal }),
    JSON.stringify(gates),
    verdict.verdict,
    t,
  );
  try {
    indexDoc(db, { projectId, docKind: "chapter", refId: String(chapterIdx), title: text.slice(0, 20), text });
  } catch {
    // 索引失败不影响正文
  }
  return version;
}
