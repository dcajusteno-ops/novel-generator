import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { callJson } from "../llm/callJson.ts";
import { getLlmConfig } from "../config/store.ts";
import { CRAFT_KIND_LABELS, type CraftDoc } from "./store.ts";

/**
 * 语义重排（LLM rerank）。
 *
 * 向量检索要额外配一个 embeddings 端点；没有也能「听懂人话」的办法是让现有的对话模型
 * 在候选里挑：把焦点和 8–12 条候选（标题 + 一句摘要）一起给它，让它按相关度重排。
 * 一次小调用几百 token，比误注入四条不相关的方法论便宜得多。
 *
 * 失败绝不抛错：任何异常都返回 null，调用方保留原顺序。
 */

export const CRAFT_RERANK_STAGE = "craft.rerank";

const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 200;
const cache = new Map<string, { order: number[]; at: number }>();

export const RerankSchema = z.object({
  picks: z.array(z.number().int().min(1).max(99)).max(12).default([]),
});

const SYSTEM = [
  "你是资深网文编辑，负责给写作参考条目排相关度。",
  "输入：当前生成阶段、频道、题材、本章焦点，以及若干候选条目（编号｜类型｜适用阶段｜标题：摘要）。",
  "任务：只挑出「对这次写作真的有用」的条目，按相关度从高到低排序。",
  "判断标准：",
  "- 说的是同一类场面/冲突/情绪，或能直接指导这次下笔，才算相关；",
  "- 只是词面沾边、或讲的是别的题材/别的阶段，不要选；",
  "- 宁缺毋滥：不确定就不要放进结果。",
  '只输出 JSON，形如 {"picks":[3,1,7]}，数字是候选编号。',
].join("\n");

export function rerankEnabled(): boolean {
  return (process.env.CRAFT_RERANK ?? "").trim().toLowerCase() !== "off";
}

function cacheKey(docIds: string[], query: RerankQuery, focus: string): string {
  return [query.stage, query.channel ?? "", query.genre ?? "", focus, docIds.join(",")].join("|");
}

export interface RerankQuery {
  stage: string;
  channel?: string;
  genre?: string;
}

export interface RerankCandidate {
  doc: CraftDoc;
  score: number;
}

/**
 * 返回重排后的候选（只含被选中的），或 null 表示「保持原顺序」。
 */
export async function rerankCraft(
  db: Db,
  query: RerankQuery,
  focus: string,
  candidates: RerankCandidate[],
  limit: number,
): Promise<RerankCandidate[] | null> {
  const text = focus.trim();
  if (!rerankEnabled() || text.length < 4) return null;
  if (candidates.length <= Math.min(2, limit)) return null;
  const cfg = getLlmConfig(db);
  if (!cfg) return null;

  const pool = candidates.slice(0, 12);
  const key = cacheKey(pool.map((c) => c.doc.id), query, text);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    const picked = cached.order.map((i) => pool[i - 1]).filter(Boolean);
    return picked.length ? picked.slice(0, limit) : null;
  }

  const lines = pool.map((c, i) => {
    const label = CRAFT_KIND_LABELS[c.doc.kind] ?? c.doc.kind;
    const gist = (c.doc.summary || c.doc.body).replace(/\s+/g, " ").slice(0, 70);
    return `${i + 1}｜${label}｜${c.doc.stage || "any"}｜${c.doc.title}${gist ? `：${gist}` : ""}`;
  });
  const user = [
    `生成阶段：${query.stage}`,
    `频道：${query.channel || "不限"}`,
    `题材：${query.genre || "不限"}`,
    `本章焦点：${text.slice(0, 400)}`,
    "",
    "候选：",
    ...lines,
  ].join("\n");

  try {
    const { value } = await callJson({
      cfg,
      system: SYSTEM,
      user,
      schema: RerankSchema,
      stage: CRAFT_RERANK_STAGE,
      maxTokens: 300,
      temperature: 0,
      timeoutMs: 30_000,
      repairs: 1,
    });
    const order = value.picks
      .map((n) => n)
      .filter((n, i, arr) => n >= 1 && n <= pool.length && arr.indexOf(n) === i);
    if (!order.length) return null;
    cache.set(key, { order, at: Date.now() });
    if (cache.size > CACHE_MAX) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, cache.size - CACHE_MAX);
      for (const [k] of oldest) cache.delete(k);
    }
    return order.map((i) => pool[i - 1]).slice(0, limit);
  } catch {
    return null;
  }
}

export function clearRerankCache(): void {
  cache.clear();
}
