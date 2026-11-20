import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { applyPatches, type PatchProposal } from "./patch.ts";
import { countOccurrences } from "./locate.ts";

/**
 * 余额链对账：单条「两章互斥」的定点补丁只能让这一对自洽，
 * 改完往往和第三章又对不上。这里按指标把全书出现过的数值句按章序列出来，
 * 让模型只回答「第几条应该改成什么数」，定位由程序用原句完成——
 * 模型不需要自己复制原文，也就不会因为标点/空格差一个字而定位失败。
 */

export interface BalancePoint {
  chapter: number;
  quote: string;
  values: number[];
  kind: "balance" | "transition" | "delta";
}

const METRIC_PATTERNS: Record<string, { balance: RegExp; transition: RegExp; delta: RegExp }> = {
  积分: {
    balance: /(?:当前总积分|当前积分余额|当前积分|总积分|积分余额|账户余额|余额)[：:]\s*(-?\d[\d,]*)/g,
    transition: /(?:余额|积分)[：:]?\s*(-?\d[\d,]*)\s*(?:→|->|—>|变成|变为)\s*(-?\d[\d,]*)/g,
    delta: /(?:奖励|扣除|消耗|花费|获得|返还|到账)[^。\n]{0,8}?(-?\d[\d,]*)\s*(?:积分|点)/g,
  },
  融合度: {
    balance: /(?:融合度|契合度)[^。\n]{0,8}?(\d{1,3}(?:\.\d+)?)\s*%/g,
    transition: /(?:融合度|契合度)[：:]?\s*(\d{1,3}(?:\.\d+)?)\s*%\s*(?:→|->|升至|降到)\s*(\d{1,3}(?:\.\d+)?)\s*%/g,
    delta: /融合度[^。\n]{0,8}?[＋+]\s*(\d{1,3}(?:\.\d+)?)\s*%/g,
  },
  倒计时: {
    balance: /(?:倒计时|剩余时间)[^。\n]{0,10}?(\d{1,3}:\d{2}(?::\d{2})?)/g,
    transition: /(?:倒计时|剩余时间)[：:]?\s*(\d{1,3}:\d{2})\s*(?:→|->)\s*(\d{1,3}:\d{2})/g,
    delta: /(?:倒计时|剩余时间)[^。\n]{0,8}?(?:减少|缩短)[^。\n]{0,8}?(\d{1,3}:\d{2})/g,
  },
  清醒度: {
    balance: /(?:清醒度|意识清醒)[^。\n]{0,8}?(\d{1,3}(?:\.\d+)?)\s*%/g,
    transition: /清醒度[：:]?\s*(\d{1,3})\s*%\s*(?:→|->)\s*(\d{1,3})\s*%/g,
    delta: /清醒度[^。\n]{0,8}?[＋+]\s*(\d{1,3})\s*%/g,
  },
  意识稳定性: {
    balance: /(?:意识稳定性|稳定度)[^。\n]{0,8}?(\d{1,3}(?:\.\d+)?)\s*%/g,
    transition: /意识稳定[^。\n]{0,8}?(\d{1,3})\s*%\s*(?:→|->)\s*(\d{1,3})\s*%/g,
    delta: /意识稳定[^。\n]{0,8}?[＋+]\s*(\d{1,3})\s*%/g,
  },
  完整度: {
    balance: /完整度[^。\n]{0,8}?(\d{1,3}(?:\.\d+)?)\s*%/g,
    transition: /完整度[：:]?\s*(\d{1,3})\s*%\s*(?:→|->)\s*(\d{1,3})\s*%/g,
    delta: /完整度[^。\n]{0,8}?[＋+]\s*(\d{1,3})\s*%/g,
  },
  污染率: {
    balance: /污染率[^。\n]{0,8}?(\d{1,3}(?:\.\d+)?)\s*%/g,
    transition: /污染率[：:]?\s*(\d{1,3})\s*%\s*(?:→|->)\s*(\d{1,3})\s*%/g,
    delta: /污染率[^。\n]{0,8}?[＋+]\s*(\d{1,3})\s*%/g,
  },
  寿命: {
    balance: /(?:寿命|剩余寿命)[^。\n]{0,8}?(-?\d[\d,]*)/g,
    transition: /寿命[：:]?\s*(-?\d[\d,]*)\s*(?:→|->)\s*(-?\d[\d,]*)/g,
    delta: /寿命[^。\n]{0,8}?[＋+-]\s*(\d[\d,]*)/g,
  },
};

function toNumber(s: string): number {
  const t = s.trim();
  const clock = t.match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
  if (clock) {
    return clock[3]
      ? Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])
      : Number(clock[1]) * 60 + Number(clock[2]);
  }
  return Number(t.replace(/[,，\s]/g, ""));
}

/** 把一个指标的数值句按章序列出（同一句只取一次） */
export function collectBalancePoints(projectId: string, metric: string, db: Db = ensureMigrated()): BalancePoint[] {
  const pat = METRIC_PATTERNS[metric];
  if (!pat) return [];
  const rows = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND word_count > 300 ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as { chapter_idx: number; content: string }[];
  const out: BalancePoint[] = [];
  for (const row of rows) {
    const seen = new Set<string>();
    for (const seg of row.content.split(/[。！？\n]/)) {
      const add = (kind: BalancePoint["kind"], quote: string, values: number[]) => {
        const key = `${kind}|${quote}`;
        if (seen.has(key) || quote.length < 4 || values.length === 0) return;
        seen.add(key);
        out.push({ chapter: row.chapter_idx, quote, values, kind });
      };
      for (const m of seg.matchAll(pat.transition)) {
        const values = m
          .slice(1)
          .filter(Boolean)
          .map((s) => toNumber(s!))
          .filter(Number.isFinite);
        if (values.length >= 2) add("transition", m[0].trim(), values);
      }
      for (const m of seg.matchAll(pat.balance)) {
        const v = toNumber(m[1]!);
        if (Number.isFinite(v)) add("balance", m[0].trim(), [v]);
      }
      for (const m of seg.matchAll(pat.delta)) {
        const raw = m[1];
        if (!raw) continue;
        const v = toNumber(raw);
        if (Number.isFinite(v)) add("delta", seg.trim().slice(0, 90), [v]);
      }
    }
  }
  return out;
}

const fixSchema = z.object({
  fixes: z
    .array(
      z.object({
        id: z.number().int().min(0),
        values: z.array(z.number()).min(1).max(2),
      }),
    )
    .max(10),
  note: z.string().max(200).optional(),
});

const SYSTEM = [
  "你在给一本长篇网文做「数值链对账」。下面按章序列出同一指标（积分/余额/倒计时等）在正文里出现过的句子，每条带一个 #序号。",
  "要求：",
  "1. 选一个最早的可信基准，令后面的每个余额 = 前一个余额 + 这两章之间正文写明的增减（奖励/扣除/消耗/时间流逝）。",
  "2. 只改与前后对不上的那一条；能改一条就不要改两条。",
  "3. 输出时只给 #序号 和修正后的数值（values），顺序与该条箭头后的数字顺序一致；不需要改的不要输出。",
  "4. 同一段内最多 10 条，按章序输出；没有问题就输出空数组。",
  "5. 积分/余额不得为负（除非正文明确写了负债机制）；倒计时按秒数给我，我会自己转回 mm:ss。",
  '【输出】{"fixes":[{"id":12,"values":[46160]}],"note":"可选"}',
].join("\n");

export interface ChainResult {
  metric: string;
  windows: number;
  applied: number;
  rejected: number;
}

const TOKEN_RE = /\d{1,3}:\d{2}(?::\d{2})?|-?\d[\d,]*/g;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 按原 token 的写法格式化新值（保留千分位/时钟格式） */
function formatValue(v: number, original: string, metric: string): string {
  const isClock = /^\d{1,3}:\d{2}(?::\d{2})?$/.test(original);
  if (isClock || metric === "倒计时") {
    const total = Math.max(0, Math.round(v));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return original.split(":").length === 3 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }
  if (metric === "融合度" || metric === "清醒度" || metric === "意识稳定性" || metric === "完整度" || metric === "污染率") {
    return String(Math.round(v * 10) / 10);
  }
  if (original.includes(",")) return v.toLocaleString("en-US");
  return String(Math.round(v));
}

/** 用原句替换其中的数字 token；找不到/不唯一就跳过该条 */
function valueToPatch(projectId: string, metric: string, point: BalancePoint, values: number[], db: Db): PatchProposal | null {
  if (!point.quote) return null;
  const row = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, point.chapter) as { content: string } | undefined;
  const content = row?.content ?? "";
  if (!content || countOccurrences(content, point.quote) !== 1) return null;
  const tokens = [...point.quote.matchAll(TOKEN_RE)];
  if (tokens.length < values.length) return null;
  let replace = point.quote;
  for (let i = values.length - 1; i >= 0; i--) {
    const t = tokens[i]!;
    const formatted = formatValue(values[i]!, t[0], metric);
    const start = t.index!;
    replace = replace.slice(0, start) + formatted + replace.slice(start + t[0].length);
  }
  if (replace === point.quote) return null;
  return { chapter: point.chapter, find: point.quote, replace, reason: `数值链对账：${metric}` };
}

function applyValueFixes(
  projectId: string,
  metric: string,
  points: BalancePoint[],
  fixes: { id: number; values: number[] }[],
  db: Db,
): { applied: number; rejected: number } {
  const patches: PatchProposal[] = [];
  let rejected = 0;
  for (const f of fixes) {
    const point = points[f.id];
    if (!point) {
      rejected += 1;
      continue;
    }
    if ((metric === "积分" || metric === "寿命") && f.values.some((v) => v < 0)) {
      rejected += 1;
      continue;
    }
    const p = valueToPatch(projectId, metric, point, f.values, db);
    if (!p) {
      rejected += 1;
      continue;
    }
    patches.push(p);
  }
  if (!patches.length) return { applied: 0, rejected };

  let res = applyPatches(projectId, patches, db);
  let applied = res.applied.length;
  rejected += res.rejected.length;
  // 整组因一条不合格而全部失败时，逐条重试，别让一条坏补丁拖累其余
  if (applied === 0 && res.rejected.length > 1) {
    for (const p of patches) {
      const single = applyPatches(projectId, [p], db);
      applied += single.applied.length;
      rejected += single.rejected.length;
    }
  }
  return { applied, rejected };
}

/** 以 12 章为窗口逐段对账；窗口之间用前一段最后一个数值衔接 */
export async function reconcileMetric(
  projectId: string,
  metric: string,
  ctx: { signal?: AbortSignal; setProgress?: (p: { done?: number; total?: number; message?: string }) => void },
  db: Db = ensureMigrated(),
  opts: { window?: number; dryRun?: boolean; rounds?: number } = {},
): Promise<ChainResult> {
  const cfg = requireLlm(db);
  const window = opts.window ?? 12;
  const rounds = opts.rounds ?? 3;
  const result: ChainResult = { metric, windows: 0, applied: 0, rejected: 0 };

  for (let round = 1; round <= rounds; round++) {
    const points = collectBalancePoints(projectId, metric, db);
    const editable = points.filter((p) => p.kind !== "delta");
    const chapters = [...new Set(editable.map((p) => p.chapter))].sort((a, b) => a - b);
    if (chapters.length < 2) break;
    const total = Math.ceil(chapters.length / window);
    let roundApplied = 0;

    for (let w = 0; w < chapters.length; w += window) {
      if (ctx.signal?.aborted) return result;
      const slice = chapters.slice(w, w + window);
      const lo = slice[0]!;
      const hi = slice[slice.length - 1]!;
      const inWindow = editable.filter((p) => p.chapter >= lo && p.chapter <= hi);
      const before = editable.filter((p) => p.chapter < lo).slice(-3);
      const fmt = (p: BalancePoint, id: number) =>
        `#${id} 第${p.chapter}章[${p.kind === "balance" ? "余额" : "变化"}]：「${p.quote}」 → ${p.values.join(" / ")}`;
      // id 用全书 points 的下标，窗口内只展示可改条目
      const table = inWindow.map((p) => fmt(p, points.indexOf(p))).join("\n");
      const head = before.length
        ? `【本段之前的最近数值（只读基准）】\n${before.map((p) => `第${p.chapter}章：「${p.quote}」 → ${p.values.join(" / ")}`).join("\n")}\n\n`
        : "";

      result.windows += 1;
      ctx.setProgress?.({ done: result.windows, total, message: `对账 ${metric}（第${round}轮）：第${lo}–${hi}章` });

      const ask = async (feedback?: string) => {
        const { value } = await callJson({
          cfg,
          schema: fixSchema,
          stage: `audit.chain.${metric}.${lo}-${hi}`,
          maxTokens: 1600,
          temperature: 0.1,
          timeoutMs: 180_000,
          repairs: 1,
          signal: ctx.signal,
          system: SYSTEM,
          user: `${head}【第${lo}–${hi}章的${metric}数值句（按章序）】\n${table}${feedback ? `\n\n${feedback}` : ""}\n\n请输出需要修正的条目。`,
        });
        return value;
      };

      const value = await ask();
      if (opts.dryRun) {
        ctx.setProgress?.({ done: result.windows, total, message: `[dry] ${metric} ${lo}-${hi} fixes=${value.fixes.length}` });
        continue;
      }
      if (value.fixes.length === 0) continue;

      let res = applyValueFixes(projectId, metric, points, value.fixes, db);
      if (res.applied === 0 && res.rejected > 0 && !ctx.signal?.aborted) {
        const retry = await ask(
          `【上一批全部未应用】有 ${res.rejected} 条 #序号 不存在或原句无法唯一定位。请只输出下表里真实存在的 #序号。`,
        );
        if (retry.fixes.length) res = applyValueFixes(projectId, metric, points, retry.fixes, db);
      }
      result.applied += res.applied;
      result.rejected += res.rejected;
      roundApplied += res.applied;
      ctx.setProgress?.({
        done: result.windows,
        total,
        message: `对账 ${metric}：第${lo}–${hi}章 应用 ${res.applied}、拒收 ${res.rejected}`,
      });
    }

    if (roundApplied === 0) break;
  }
  return result;
}
