import type { Db } from "../db/driver.ts";
import { getLlmConfig } from "../config/store.ts";
import { keySlotOf, requestHeadersFor, type LlmConfig } from "./providers.ts";

/**
 * 文本向量（embedding）。
 *
 * 检索要「听懂人话」只能靠向量：本章焦点写「主角被当众踩一脚」，
 * 库里的案例写「首战小胜后立刻给羞辱」，字面没有一词重合，FTS 永远命中不了。
 *
 * 这里刻意做成「可选能力」：
 * - 配了 `NOVEL_EMBED_MODEL` 才启用（DeepSeek 本身不提供 embeddings，
 *   一般要把 baseUrl 指到硅基流动 / OpenAI / 本地 Ollama 这类提供 /embeddings 的端点）；
 * - 没配就返回 null，上层退回字面+同义检索，不会报错、不会拖慢生成；
 * - `hash:<维数>` 是测试与离线兜底用的确定性哈希向量（字符二元组 + 哈希桶），
 *   不联网、可复现，用来验证整条链路的数学与分层顺序。
 */

export interface Embedder {
  model: string;
  dim: number;
  /** 是否为真模型（hash 兜底为 false） */
  real: boolean;
  embed(texts: string[]): Promise<number[][]>;
}

export interface EmbedderStatus {
  model: string;
  dim: number;
  real: boolean;
}

const EMBED_TIMEOUT_MS = 25_000;
const EMBED_BATCH = 32;
/** 端点不支持 /embeddings 时别每章都去撞一次 */
let disabledUntil = 0;
let lastError = "";

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function normalize(vec: number[]): number[] {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const norm = Math.sqrt(sum);
  if (!norm) return vec;
  return vec.map((v) => v / norm);
}

/** 确定性哈希向量：字符 + 二元组落桶，L2 归一化。仅用于测试与无网兜底。 */
export function hashEmbed(text: string, dim = 128): number[] {
  const vec = new Array<number>(dim).fill(0);
  const t = text.replace(/\s+/g, "").toLowerCase();
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (!ch.trim()) continue;
    vec[fnv1a(ch) % dim] += 1;
    if (i + 1 < t.length) vec[fnv1a(t.slice(i, i + 2)) % dim] += 0.8;
  }
  return normalize(vec);
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

function hashEmbedder(dim: number): Embedder {
  return {
    model: `hash:${dim}`,
    dim,
    real: false,
    async embed(texts) {
      return texts.map((t) => hashEmbed(t, dim));
    },
  };
}

function keyOf(cfg: LlmConfig): string {
  return cfg.apiKey || cfg.apiKeys?.[keySlotOf(cfg.profileId, cfg.baseUrl)] || "";
}

function remoteEmbedder(cfg: LlmConfig, baseUrl: string, model: string): Embedder {
  const headers = requestHeadersFor({ ...cfg, baseUrl, apiFormat: "openai" });
  return {
    model,
    dim: 0,
    real: true,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const batch = texts.slice(i, i + EMBED_BATCH);
        const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/embeddings`, {
          method: "POST",
          headers,
          body: JSON.stringify({ model, input: batch }),
          signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`embeddings ${res.status}：${text.slice(0, 200)}`);
        }
        const json = (await res.json()) as { data?: { embedding?: number[] }[] };
        const rows = json.data ?? [];
        if (rows.length !== batch.length) throw new Error(`embeddings 返回条数不符：${rows.length}/${batch.length}`);
        for (const r of rows) {
          if (!Array.isArray(r.embedding) || !r.embedding.length) throw new Error("embeddings 返回空向量");
          out.push(r.embedding);
        }
      }
      this.dim = out[0]?.length ?? this.dim;
      return out;
    },
  };
}

/** 当前可用的向量器；没配 `NOVEL_EMBED_MODEL` 或最近失败过就返回 null */
export function resolveEmbedder(db: Db): Embedder | null {
  if (Date.now() < disabledUntil) return null;
  const model = (process.env.NOVEL_EMBED_MODEL ?? "").trim();
  if (!model) return null;
  const hash = /^hash:(\d{2,4})$/.exec(model);
  if (hash) return hashEmbedder(Math.max(16, Math.min(1024, Number(hash[1]))));

  const cfg = getLlmConfig(db);
  const baseUrl = (process.env.NOVEL_EMBED_BASE_URL ?? cfg?.baseUrl ?? "").trim();
  if (!baseUrl || !cfg) return null;
  const key = (process.env.NOVEL_EMBED_API_KEY ?? keyOf(cfg)).trim();
  const withKey: LlmConfig = key
    ? { ...cfg, apiKey: key, apiKeys: { ...(cfg.apiKeys ?? {}), [keySlotOf(cfg.profileId, baseUrl)]: key } }
    : cfg;
  return remoteEmbedder(withKey, baseUrl, model);
}

/** 记录一次失败并冷却一段时间，避免端点不支持时每个阶段都去撞 */
export function noteEmbedFailure(message: string): void {
  lastError = message;
  disabledUntil = Date.now() + 5 * 60_000;
}

export function embedderStatus(db: Db): EmbedderStatus | null {
  if (Date.now() < disabledUntil) return null;
  const model = (process.env.NOVEL_EMBED_MODEL ?? "").trim();
  if (!model) return null;
  const hash = /^hash:(\d{2,4})$/.exec(model);
  if (hash) return { model, dim: Math.max(16, Math.min(1024, Number(hash[1]))), real: false };
  const cfg = getLlmConfig(db);
  if (!cfg) return null;
  return { model, dim: 0, real: true };
}

export function lastEmbedError(): string {
  return lastError;
}
