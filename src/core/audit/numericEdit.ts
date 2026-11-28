import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { applyPatches, type ApplyPatchesResult, type PatchProposal } from "./patch.ts";
import type { AuditIssue } from "./audit.ts";

/**
 * 数值类矛盾的「按编号改数字」修补器。
 *
 * 让模型逐字复制原句（find）是此前 30% 失败率的根源：它经常少一个字、改一个标点。
 * 这里由程序把含数字的相关句子编号，模型只回答「第几号句、数字依次改成多少」，
 * 程序用数字 token 做替换 —— 定位永远不会失败。
 */

interface Row {
  chapter_idx: number;
  content: string;
}

interface NumToken {
  raw: string;
  value: number;
  start: number;
}

export interface NumCandidate {
  id: number;
  chapter: number;
  text: string;
  numbers: NumToken[];
}

const NUM_RE = /\d{1,3}:\d{2}(?::\d{2})?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;

const KEY_RE = /积分|余额|寿命|融合度|倒计时|清醒度|意识稳定|完整度|污染率|修正值|阶位|等级|时辰/;

export function tokenizeNumbers(text: string): NumToken[] {
  const out: NumToken[] = [];
  for (const m of text.matchAll(NUM_RE)) {
    const raw = m[0];
    const start = m.index ?? 0;
    let value: number;
    let scale = 1;
    let s = raw;
    if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(raw)) {
      const parts = raw.split(":").map(Number);
      value = parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0] * 3600 + parts[1] * 60 + parts[2];
    } else {
      if (s.endsWith("万")) {
        scale = 10_000;
        s = s.slice(0, -1);
      } else if (s.endsWith("亿")) {
        scale = 100_000_000;
        s = s.slice(0, -1);
      }
      value = Number(s.replace(/,/g, "")) * scale;
    }
    out.push({ raw, value, start });
  }
  return out;
}

function formatValue(value: number, raw: string): string {
  if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(raw)) {
    const sec = Math.max(0, Math.round(value));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }
  if (raw.includes(",")) return Math.round(value).toLocaleString("en-US");
  if (raw.endsWith("万")) return `${Math.round(value / 10_000)}万`;
  if (raw.endsWith("亿")) return `${Math.round(value / 100_000_000)}亿`;
  return String(Math.round(value * 100) / 100);
}

/** 挑出与矛盾最相关的含数字句子 */
export function collectNumberCandidates(issue: AuditIssue, rows: Row[], perChapter = 8): NumCandidate[] {
  const evNums = new Set(
    (issue.evidence ?? []).flatMap((e) => tokenizeNumbers(e.quote).map((t) => String(t.value))),
  );
  const out: NumCandidate[] = [];
  let id = 0;
  for (const row of rows) {
    const sentences = row.content.match(/[^。！？\n]{6,300}[。！？]?/g) ?? [];
    const scored = sentences
      .map((s) => {
        const text = s.trim();
        const nums = tokenizeNumbers(text);
        let score = 0;
        if (nums.some((n) => evNums.has(String(n.value)))) score += 2;
        if (KEY_RE.test(text)) score += 1;
        if (nums.length >= 2) score += 0.5;
        return { text, nums, score };
      })
      .filter((s) => s.nums.length > 0 && s.score > 0 && s.text.length >= 6)
      .sort((a, b) => b.score - a.score)
      .slice(0, perChapter);
    for (const s of scored) out.push({ id: id++, chapter: row.chapter_idx, text: s.text, numbers: s.nums });
  }
  return out;
}

/** 证据里同一个数值键已经是负数时，把后续值统一成同一个负数不算硬冲突 */
function countOccurrences(content: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = content.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

export function negativeBaselineAllowed(issue: AuditIssue, text: string): boolean {
  const key = KEY_RE.exec(text)?.[0] ?? "";
  if (!key) return false;
  return (issue.evidence ?? []).some((e) => e.quote.includes(key) && /-\d/.test(e.quote));
}

/** 证据里最早出现的那个值，就是这条数值链的基准 */
function baselineKeyValue(issue: AuditIssue, key: string): number | null {
  const ev = [...(issue.evidence ?? [])].sort((a, b) => a.chapter - b.chapter);
  for (const e of ev) {
    const m = new RegExp(`${key}[：:]?\\s*(-?\\d[\\d,]*(?:\\.\\d+)?)`).exec(e.quote);
    if (m) return Number(m[1].replace(/,/g, ""));
  }
  return null;
}

function keyValueOf(text: string, key: string): number | null {
  const m = new RegExp(`${key}[：:]?\\s*(-?\\d[\\d,]*(?:\\.\\d+)?)`).exec(text);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

const resultSchema = z.object({
  fixes: z
    .array(
      z.object({
        id: z.number().int().min(0),
        values: z.array(z.number()).min(1).max(4),
        reason: z.string().max(120).optional(),
      }),
    )
    .max(8),
  note: z.string().max(200).optional(),
});

const SYSTEM = [
  "你是这本书的校对编辑，任务是修正一条已确认的数值/时间类矛盾。",
  "下面给出候选句（带 #编号）和它们包含的数字（按出现顺序）。",
  "输出：需要修改的候选句 #编号 + 该句数字的正确取值（按原句出现顺序，长度必须与数字个数一致；不想改的数字原样回填）。",
  "要求：",
  "1. 以【证据】【状态卡基线】里的数字为准；若矛盾是两边不同步，优先让后出现的句服从先出现的基准。",
  "2. 不要增加或减少数字，不要改与矛盾无关的数字。",
  "3. 积分/寿命一般不能出现负数；但如果【证据】里同一个数值键本身就是负数（如上一章面板已写 -100），就以那个负数为基线，允许把后续值统一成同样的负数；倒计时用秒或原格式（如 03:20）。",
  "4. 若候选句都不足以解决，输出空 fixes，并在 note 说明。",
  '【输出】{"fixes":[{"id":2,"values":[1700,900],"reason":"..."}],"note":"可选"}',
].join("\n");

/**
 * 让模型从编号句里改数字；定位由程序完成。
 */
export async function editNumbers(
  projectId: string,
  issue: AuditIssue,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal; authorityBlock?: string; feedback?: string } = {},
): Promise<{ result: ApplyPatchesResult | null; note?: string }> {
  const wanted = [...new Set(issue.chapters)].sort((a, b) => a - b);
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND chapter_idx IN (${wanted.map(() => "?").join(",")})`,
    )
    .all(projectId, ...wanted) as unknown as Row[];
  const candidates = collectNumberCandidates(issue, rows);
  if (!candidates.length) return { result: null, note: "没有含数字的候选句" };

  const cfg = requireLlm(db);
  const { value } = await callJson({
    cfg,
    schema: resultSchema,
    stage: `audit.numeric.${wanted.join("-")}`,
    maxTokens: 1600,
    temperature: 0,
    timeoutMs: 150_000,
    repairs: 1,
    signal: opts.signal,
    system: SYSTEM,
    user: [
      `【矛盾】[${issue.type}] ${wanted.map((n) => `第${n}章`).join("、")}`,
      issue.description,
      issue.suggestion ? `【建议】${issue.suggestion}` : "",
      `【证据】\n${(issue.evidence ?? []).map((e) => `第${e.chapter}章「${e.quote}」`).join("\n") || "（无）"}`,
      opts.authorityBlock ? `【状态卡基线】\n${opts.authorityBlock}` : "",
      opts.feedback ? `【上次失败原因】\n${opts.feedback}` : "",
      `【候选句】\n${candidates
        .map((c) => `#${c.id} 第${c.chapter}章「${c.text}」 数字：${c.numbers.map((n) => n.value).join(", ")}`)
        .join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(
        `log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        projectId,
        `audit.numeric.${wanted.join("-")}`,
        cfg.model,
        u?.promptTokens ?? 0,
        u?.completionTokens ?? 0,
        u?.latencyMs ?? 0,
        Date.now(),
      );
    },
  });

  if (process.env.FIX_DEBUG) {
    console.error("[NUM_DEBUG] note=" + (value.note ?? "") + " fixes=" + JSON.stringify(value.fixes));
    console.error("[NUM_DEBUG] candidates=" + JSON.stringify(candidates.slice(0, 6).map((c) => ({ id: c.id, ch: c.chapter, text: c.text, nums: c.numbers.map((n) => n.value) }))));
  }
  if (!value.fixes.length) return { result: null, note: value.note };
  const patches: PatchProposal[] = [];
  const mismatched: string[] = [];
  for (const f of value.fixes) {
    const c = candidates[f.id];
    if (!c) continue;
    if (f.values.length !== c.numbers.length) continue;
    if (
      /积分|寿命/.test(c.text) &&
      f.values.some((v) => v < 0) &&
      !negativeBaselineAllowed(issue, c.text)
    )
      continue;
    let replace = "";
    let cursor = 0;
    c.numbers.forEach((n, i) => {
      replace += c.text.slice(cursor, n.start) + formatValue(f.values[i], n.raw);
      cursor = n.start + n.raw.length;
    });
    replace += c.text.slice(cursor);
    if (replace === c.text) continue;
    // 程序侧兜底：键值必须落在证据基准上（比如证据是 -100，就不能写成 100 或 500）
    const key = KEY_RE.exec(c.text)?.[0] ?? "";
    if (key) {
      const baseline = baselineKeyValue(issue, key);
      const got = keyValueOf(replace, key);
      if (baseline !== null && got !== null && got !== baseline) {
        // 模型常把基准值写成正数（它以为正文里已经带负号）：这里按基准补回符号
        if (Math.abs(got) === Math.abs(baseline)) {
          replace = replace.replace(new RegExp(`(${key}[：:]?\\s*)-?${Math.abs(got)}`), `$1${baseline}`);
          if (keyValueOf(replace, key) === baseline) {
            // 符号已按基准修正，继续走后面的应用流程
          } else {
            mismatched.push(`「${key}」应写成 ${baseline}，本次给的是 ${got}`);
            continue;
          }
        } else {
          mismatched.push(`「${key}」应写成 ${baseline}，本次给的是 ${got}`);
          continue;
        }
      }
    }
    const occ = countOccurrences(rows.find((r) => r.chapter_idx === c.chapter)?.content ?? "", c.text);
    patches.push({ chapter: c.chapter, find: c.text, replace, reason: f.reason ?? "数值修正", all: occ > 1 });
  }
  if (process.env.FIX_DEBUG) {
    console.error("[NUM_DEBUG] patches=" + JSON.stringify(patches));
  }
  if (!patches.length && mismatched.length && !opts.feedback) {
    // 一次带反馈重试：明确告诉模型基准值，避免它把负数写成正数
    return editNumbers(projectId, issue, db, {
      ...opts,
      feedback: `上一版不可用：${mismatched.slice(0, 3).join("；")}。请严格把「${KEY_RE.exec(mismatched[0])?.[0] ?? "该数值"}」写成证据里的基准值，保留负号。`,
    });
  }
  if (!patches.length) return { result: null, note: value.note ?? "模型未给出有效数值" };

  let merged: ApplyPatchesResult | null = applyPatches(projectId, patches, db);
  if (process.env.FIX_DEBUG) {
    console.error("[NUM_DEBUG] applied=" + merged.applied.length + " rejected=" + JSON.stringify(merged.rejected));
  }
  if (merged.applied.length === 0) {
    // 整组失败时逐条应用，避免一条坏补丁连坐
    const parts: ApplyPatchesResult[] = [];
    for (const p of patches) {
      const r = applyPatches(projectId, [p], db);
      if (r.applied.length) parts.push(r);
      if (opts.signal?.aborted) break;
    }
    if (parts.length) {
      const all: ApplyPatchesResult = {
        applied: parts.flatMap((p) => p.applied),
        rejected: parts.flatMap((p) => p.rejected),
        before: new Map(parts.flatMap((p) => [...p.before])),
        versionIds: parts.flatMap((p) => p.versionIds),
        qualityIds: parts.flatMap((p) => p.qualityIds),
        wordDelta: new Map(parts.flatMap((p) => [...p.wordDelta])),
      };
      merged = all;
    }
  }
  return { result: merged, note: value.note };
}
