import type { z } from "zod";
import { chat, type ChatMessage } from "./client.ts";
import { parseJsonLoose } from "./jsonRepair.ts";
import type { LlmConfig } from "./providers.ts";

export interface CallJsonOptions<T> {
  cfg: LlmConfig;
  system: string;
  user: string;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  stage: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  /** 首次校验失败后，最多再修几次（默认 1） */
  repairs?: number;
  onUsage?: (u: { model: string; promptTokens: number; completionTokens: number; latencyMs: number }) => void;
  signal?: AbortSignal;
}

export class SchemaError extends Error {
  raw: string;
  constructor(message: string, raw: string) {
    super(message);
    this.name = "SchemaError";
    this.raw = raw;
  }
}

function getPath(root: unknown, path: (string | number)[]): unknown {
  let cur: unknown = root;
  for (const p of path) {
    if (cur == null) return undefined;
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur;
}

function setPath(root: unknown, path: (string | number)[], next: unknown): void {
  if (path.length === 0) return;
  let cur: unknown = root;
  for (let i = 0; i < path.length - 1; i++) {
    if (cur == null) return;
    cur = (cur as Record<string | number, unknown>)[path[i]];
  }
  if (cur == null) return;
  (cur as Record<string | number, unknown>)[path[path.length - 1]] = next;
}

/**
 * 模型「写超了」是纯格式问题：按 zod 报的 maximum 截断字符串/裁剪数组后重试解析。
 * 不这样做的话，一个 200 字的上限会让整块内容被判死、用户看到一个永远空着的字段。
 */
export function coerceToSchema<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): { ok: true; value: T } | { ok: false; error: string } {
  let cur = value;
  for (let round = 0; round < 10; round++) {
    const r = schema.safeParse(cur);
    if (r.success) return { ok: true, value: r.data };
    let changed = false;
    for (const issue of r.error.issues) {
      const max = (issue as { maximum?: unknown }).maximum;
      if (issue.code !== "too_big" || typeof max !== "number" || issue.path.length === 0) continue;
      if (issue.type === "string") {
        const s = getPath(cur, issue.path);
        if (typeof s === "string" && s.length > max) {
          setPath(cur, issue.path, s.slice(0, Math.max(1, max - 1)) + "…");
          changed = true;
        }
      } else if (issue.type === "array") {
        const a = getPath(cur, issue.path);
        if (Array.isArray(a) && a.length > max) {
          setPath(cur, issue.path, a.slice(0, max));
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const final = schema.safeParse(cur);
  if (final.success) return { ok: true, value: final.data };
  return {
    ok: false,
    error: final.error.issues
      .slice(0, 6)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("；"),
  };
}

/**
 * 「调模型要结构」这一类操作只有这一条路径：
 * 请求 → 抢救 JSON → zod 校验 → 把错误回喂修复一次。
 *
 * 所有 stage 都走它，保证 JSON 失败的兜底行为一致，不用每处重写一遍。
 */
export async function callJson<T>(opts: CallJsonOptions<T>): Promise<{ value: T; raw: string; repaired: boolean }> {
  const messages: ChatMessage[] = [
    { role: "system", content: opts.system },
    { role: "user", content: opts.user },
  ];

  const maxRepairs = opts.repairs ?? 1;
  let lastRaw = "";
  let lastError = "";

  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    const res = await chat(opts.cfg, {
      messages,
      json: true,
      maxTokens: opts.maxTokens ?? 4096,
      temperature: opts.temperature,
      timeoutMs: opts.timeoutMs ?? 180_000,
      stage: opts.stage,
      signal: opts.signal,
      onUsage: opts.onUsage,
    });
    lastRaw = res.text;

    const parsed = parseJsonLoose<unknown>(res.text);
    if (!parsed.ok) {
      lastError = `返回不是合法 JSON（${parsed.error}）`;
    } else {
      const coerced = coerceToSchema(opts.schema, parsed.value);
      if (coerced.ok) {
        return { value: coerced.value, raw: res.text, repaired: true };
      }
      lastError = coerced.error;
    }

    if (attempt === maxRepairs) break;

    messages.push({ role: "assistant", content: res.text.slice(0, 3500) });
    messages.push({
      role: "user",
      content: [
        "上一次输出没有通过校验。",
        `错误：${lastError}`,
        "",
        "请只修掉这些错误，重新输出**完整**的 JSON。不要解释、不要 markdown 代码块。",
      ].join("\n"),
    });
  }

  throw new SchemaError(lastError || "结构校验失败", lastRaw);
}
