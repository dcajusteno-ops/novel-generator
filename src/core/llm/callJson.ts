import type { z } from "zod";
import { chat, type ChatMessage } from "./client.ts";
import { parseJsonLoose } from "./jsonRepair.ts";
import type { LlmConfig } from "./providers.ts";

export interface CallJsonOptions<T> {
  cfg: LlmConfig;
  system: string;
  user: string;
  schema: z.ZodType<T>;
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
      const checked = opts.schema.safeParse(parsed.value);
      if (checked.success) {
        return { value: checked.data, raw: res.text, repaired: parsed.repaired || attempt > 0 };
      }
      lastError = checked.error.issues
        .slice(0, 6)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("；");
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
