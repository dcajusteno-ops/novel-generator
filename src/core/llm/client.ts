import type { LlmConfig } from "./providers.ts";
import { writerModelOf, modelStageKey, apiFormatOf, requestHeadersFor, type ApiFormat } from "./providers.ts";
import { LlmError, classifyHttp } from "./errors.ts";
import { estimateTokens } from "./tokens.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatParams {
  messages: ChatMessage[];
  /** 覆盖配置里的温度 */
  temperature?: number;
  maxTokens?: number;
  model?: string;
  /** 要求返回 JSON */
  json?: boolean;
  signal?: AbortSignal;
  /** 用写作模型（更便宜）而不是主线模型 */
  useWriterModel?: boolean;
  timeoutMs?: number;
  /** 供上层记 llm_call_log，客户端自己不认识数据库 */
  onUsage?: (u: UsageInfo) => void;
  stage?: string;
  /** 最多尝试几次（默认 4，退避重试）。连通性测试用 1，别让人干等 4 分钟 */
  maxAttempts?: number;
}

export interface UsageInfo {
  model: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  cachedTokens?: number;
  /** 推理型模型的思考 token，会占用 completion 预算 */
  reasoningTokens?: number;
  stage?: string;
}

export interface ChatResult extends UsageInfo {
  text: string;
  finishReason: string;
}

const DEFAULT_TIMEOUT = 180_000;
const MAX_ATTEMPTS = 4;

interface PreparedPrompt {
  model: string;
  messages: ChatMessage[];
}

/** 选模型 + 注入分阶段身份，产出各协议共用的「模型 + 消息」 */
function prepareMessages(cfg: LlmConfig, p: ChatParams): PreparedPrompt {
  // 优先级：调用方显式 model > 分阶段 model > writerModel > 主线 model
  const stageKey = modelStageKey(p.stage);
  const stageModel = stageKey ? (cfg.stageModels?.[stageKey] ?? "").trim() : "";
  const explicit = (p.model ?? "").trim();
  const model = explicit || stageModel || (p.useWriterModel ? writerModelOf(cfg) : cfg.model);
  // 分阶段身份/职责：合并到第一条 system，不额外增加一条 system 消息（部分供应商只认一条）
  const role = stageKey ? (cfg.stageRoles?.[stageKey] ?? "").trim() : "";
  let messages = p.messages;
  if (role) {
    messages = [...p.messages];
    if (messages[0]?.role === "system") {
      messages[0] = { role: "system", content: `【角色/职责】${role}\n\n${messages[0].content}` };
    } else {
      messages.unshift({ role: "system", content: `【角色/职责】${role}` });
    }
  }
  return { model, messages };
}

function chatUrl(cfg: LlmConfig, model: string, stream: boolean): string {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const custom = (cfg.chatPath ?? "").trim().replace(/^\/+/, "");
  if (custom) return `${base}/${custom}`;

  const format = apiFormatOf(cfg);
  if (format === "openai") return `${base}/chat/completions`;
  if (format === "openai-responses") return `${base}/responses`;
  if (format === "anthropic") return `${base}/messages`;

  const m = model.replace(/^models\//, "");
  return `${base}/models/${encodeURIComponent(m)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
}

function buildRequestBody(
  cfg: LlmConfig,
  p: ChatParams,
  prepared: PreparedPrompt,
  stream: boolean,
): Record<string, unknown> {
  const format = apiFormatOf(cfg);
  const temperature = p.temperature ?? (p.json ? cfg.temperature.json : cfg.temperature.text);
  const maxTokens = p.maxTokens;

  if (format === "anthropic") {
    const system = prepared.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const messages = prepared.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content }));
    const body: Record<string, unknown> = {
      model: prepared.model,
      messages,
      // Anthropic 的 max_tokens 是必填项
      max_tokens: maxTokens ?? 4096,
      stream,
    };
    if (system) body.system = system;
    if (!cfg.caps.temperatureLocked) body.temperature = temperature;
    return body;
  }

  if (format === "gemini") {
    const system = prepared.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const contents = prepared.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
    const generationConfig: Record<string, unknown> = {};
    if (!cfg.caps.temperatureLocked) generationConfig.temperature = temperature;
    if (maxTokens) generationConfig.maxOutputTokens = maxTokens;
    if (p.json && cfg.caps.jsonObject) generationConfig.responseMimeType = "application/json";

    const body: Record<string, unknown> = { contents };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
    return body;
  }

  if (format === "openai-responses") {
    const system = prepared.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const input = prepared.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role, content: m.content }));
    const body: Record<string, unknown> = { model: prepared.model, input, stream };
    if (system) body.instructions = system;
    if (!cfg.caps.temperatureLocked) body.temperature = temperature;
    if (maxTokens) body.max_output_tokens = maxTokens;
    if (p.json && cfg.caps.jsonObject) body.text = { format: { type: "json_object" } };
    return body;
  }

  const body: Record<string, unknown> = {
    model: prepared.model,
    messages: prepared.messages,
    stream,
  };
  if (!cfg.caps.temperatureLocked) body.temperature = temperature;
  if (maxTokens) body.max_tokens = maxTokens;
  if (p.json) {
    if (cfg.caps.jsonObject) {
      body.response_format = { type: "json_object" };
    } else if (cfg.profileId === "ollama") {
      // Ollama 用 format 字段，不支持 response_format
      body.format = "json";
    }
    // 其余情况靠 prompt 强约束 + jsonRepair
  }
  return body;
}

interface RequestSpec {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  model: string;
}

function buildRequest(cfg: LlmConfig, p: ChatParams, stream: boolean): RequestSpec {
  const prepared = prepareMessages(cfg, p);
  return {
    url: chatUrl(cfg, prepared.model, stream),
    headers: requestHeadersFor(cfg),
    body: buildRequestBody(cfg, p, prepared, stream),
    model: prepared.model,
  };
}

function hasJsonDirective(cfg: LlmConfig, body: Record<string, unknown>): boolean {
  const format = apiFormatOf(cfg);
  if (format === "openai") return Boolean(body.response_format) || body.format === "json";
  if (format === "openai-responses") return Boolean(body.text);
  if (format === "gemini") return Boolean((body.generationConfig as Record<string, unknown> | undefined)?.responseMimeType);
  return false;
}

function stripJsonDirective(cfg: LlmConfig, body: Record<string, unknown>): void {
  const format = apiFormatOf(cfg);
  if (format === "openai") {
    delete body.response_format;
    delete body.format;
    return;
  }
  if (format === "openai-responses") {
    delete body.text;
    return;
  }
  if (format === "gemini") {
    const g = body.generationConfig as Record<string, unknown> | undefined;
    if (g) delete g.responseMimeType;
  }
}

interface FetchHandle {
  res: Response;
  /** 调用方读完响应体后必须调用；超时定时器要活到 body 读完 */
  done: () => void;
}

/**
 * 关键：定时器不能只覆盖到「拿到响应头」。
 * NVIDIA NIM 这类端点会先回 200，再把响应体挂住（推理模型/排队时常见），
 * 如果在 fetch 返回时就 clearTimeout，后面 res.text() / reader.read() 会永远卡死。
 */
async function doFetch(
  spec: RequestSpec,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<FetchHandle> {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(new Error("aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };

  const hardTimeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort(new Error("timeout"));
      // undici 对 abort 的响应可能慢好几秒；这里直接拒绝，保证到点就返回
      reject(new LlmError("TIMEOUT", `请求超时（${timeoutMs}ms）`, { retryable: false }));
    }, timeoutMs);
  });

  try {
    const res = await Promise.race([
      fetch(spec.url, {
        method: "POST",
        headers: spec.headers,
        body: JSON.stringify(spec.body),
        signal: ctrl.signal,
      }),
      hardTimeout,
    ]);
    return { res, done };
  } catch (err) {
    done();
    if (signal?.aborted) throw new LlmError("ABORTED", "已中断", { retryable: false });
    if (err instanceof LlmError) throw err;
    const msg = (err as Error)?.message ?? "";
    if (/timeout/i.test(msg)) throw new LlmError("TIMEOUT", `请求超时（${timeoutMs}ms）`, { retryable: false });
    throw new LlmError("NETWORK", `网络请求失败：${msg}`, { detail: msg });
  }
}

function bodyReadError(err: unknown, timeoutMs: number, signal?: AbortSignal): LlmError {
  if (signal?.aborted) return new LlmError("ABORTED", "已中断", { retryable: false });
  const msg = (err as Error)?.message ?? String(err);
  if (/timeout|abort/i.test(msg)) {
    // body 已经挂了，重试大概率还是挂；交给上层决定是否换模型
    return new LlmError("TIMEOUT", `请求超时（${timeoutMs}ms，含响应体）`, { detail: msg, retryable: false });
  }
  return new LlmError("NETWORK", `读取响应失败：${msg}`, { detail: msg });
}

/**
 * 只靠 AbortController 不够：undici 在 body 读到一半时可能十几秒才响应 abort。
 * 这里用 Promise.race 再兜一层，保证到点就返回 TIMEOUT，而不是等底层 socket 超时。
 */
async function readResponseText(handle: FetchHandle, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      handle.res.text(),
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => {
          try {
            void handle.res.body?.cancel();
          } catch {
            /* ignore */
          }
          reject(new LlmError("TIMEOUT", `请求超时（${timeoutMs}ms，含响应体）`, { retryable: false }));
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    // 响应体已经挂住，原样重试大概率还是挂，不要白白再等 N 轮
    if (err instanceof LlmError && err.code === "TIMEOUT") throw err;
    throw bodyReadError(err, timeoutMs, signal);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function usageOpenAI(
  json: Record<string, unknown>,
  model: string,
  latencyMs: number,
  stage?: string,
): UsageInfo {
  const u = (json.usage ?? {}) as Record<string, number>;
  const details = (json.usage as Record<string, unknown> | undefined)?.prompt_tokens_details as
    | { cached_tokens?: number }
    | undefined;
  const comp = (json.usage as Record<string, unknown> | undefined)?.completion_tokens_details as
    | { reasoning_tokens?: number }
    | undefined;
  return {
    model,
    promptTokens: num(u.prompt_tokens),
    completionTokens: num(u.completion_tokens),
    latencyMs,
    cachedTokens: details?.cached_tokens,
    reasoningTokens: comp?.reasoning_tokens,
    stage,
  };
}

function usageAnthropic(
  usage: Record<string, unknown> | undefined,
  model: string,
  latencyMs: number,
  stage?: string,
): UsageInfo {
  const u = usage ?? {};
  const cached = num(u.cache_read_input_tokens);
  return {
    model,
    promptTokens: num(u.input_tokens) + cached + num(u.cache_creation_input_tokens),
    completionTokens: num(u.output_tokens),
    latencyMs,
    cachedTokens: cached || undefined,
    stage,
  };
}

function usageGemini(
  usage: Record<string, unknown> | undefined,
  model: string,
  latencyMs: number,
  stage?: string,
): UsageInfo {
  const u = usage ?? {};
  return {
    model,
    promptTokens: num(u.promptTokenCount),
    completionTokens: num(u.candidatesTokenCount),
    latencyMs,
    cachedTokens: num(u.cachedContentTokenCount) || undefined,
    reasoningTokens: num(u.thoughtsTokenCount) || undefined,
    stage,
  };
}

function usageResponses(
  usage: Record<string, unknown> | undefined,
  model: string,
  latencyMs: number,
  stage?: string,
): UsageInfo {
  const u = usage ?? {};
  const inDetails = u.input_tokens_details as { cached_tokens?: number } | undefined;
  const outDetails = u.output_tokens_details as { reasoning_tokens?: number } | undefined;
  return {
    model,
    promptTokens: num(u.input_tokens),
    completionTokens: num(u.output_tokens),
    latencyMs,
    cachedTokens: inDetails?.cached_tokens,
    reasoningTokens: outDetails?.reasoning_tokens,
    stage,
  };
}

/** 流式里 Anthropic / Gemini 会把 usage 拆到多个事件，取非零值合并 */
function mergeUsage(prev: UsageInfo, next: UsageInfo): UsageInfo {
  return {
    ...prev,
    ...next,
    promptTokens: next.promptTokens || prev.promptTokens,
    completionTokens: next.completionTokens || prev.completionTokens,
    cachedTokens: next.cachedTokens ?? prev.cachedTokens,
    reasoningTokens: next.reasoningTokens ?? prev.reasoningTokens,
  };
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function extractResponsesText(json: Record<string, unknown>): string {
  if (typeof json.output_text === "string") return json.output_text;
  const output = json.output as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(output)) return "";
  const parts: string[] = [];
  for (const item of output) {
    if (typeof item.text === "string") parts.push(item.text);
    const content = item.content as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (typeof c.text === "string") parts.push(c.text);
    }
  }
  return parts.join("");
}

function mapAnthropicStop(s: string): string {
  return s === "max_tokens" ? "length" : s;
}

function mapGeminiStop(s: string): string {
  if (s === "MAX_TOKENS") return "length";
  if (!s || s === "FINISH_REASON_UNSPECIFIED") return "stop";
  return s.toLowerCase();
}

function parseChatResponse(
  cfg: LlmConfig,
  json: Record<string, unknown>,
  model: string,
  latencyMs: number,
  stage?: string,
): ChatResult {
  const format = apiFormatOf(cfg);

  if (format === "anthropic") {
    const blocks = json.content as Array<{ type?: string; text?: string }> | undefined;
    const text = (blocks ?? [])
      .filter((b) => b.type === "text" || typeof b.text === "string")
      .map((b) => b.text ?? "")
      .join("");
    const usage = usageAnthropic(json.usage as Record<string, unknown> | undefined, model, latencyMs, stage);
    return { ...usage, text, finishReason: mapAnthropicStop(String(json.stop_reason ?? "stop")) };
  }

  if (format === "gemini") {
    const cand = (json.candidates as Array<Record<string, unknown>> | undefined)?.[0];
    const parts = ((cand?.content as Record<string, unknown> | undefined)?.parts ?? []) as Array<{
      text?: string;
    }>;
    const text = parts.map((p) => p.text ?? "").join("");
    const usage = usageGemini(json.usageMetadata as Record<string, unknown> | undefined, model, latencyMs, stage);
    return { ...usage, text, finishReason: mapGeminiStop(String(cand?.finishReason ?? "STOP")) };
  }

  if (format === "openai-responses") {
    const status = String(json.status ?? "");
    const reason = (json.incomplete_details as { reason?: string } | undefined)?.reason;
    const finishReason = status === "incomplete" ? (reason === "max_output_tokens" ? "length" : "stop") : "stop";
    const usage = usageResponses(json.usage as Record<string, unknown> | undefined, model, latencyMs, stage);
    return { ...usage, text: extractResponsesText(json), finishReason };
  }

  const choices = json.choices as
    | Array<{ message?: { content?: unknown }; finish_reason?: string }>
    | undefined;
  const usage = usageOpenAI(json, model, latencyMs, stage);
  return {
    ...usage,
    text: contentToText(choices?.[0]?.message?.content),
    finishReason: choices?.[0]?.finish_reason ?? "stop",
  };
}

interface StreamEvent {
  delta?: string;
  finishReason?: string;
  usage?: UsageInfo;
  error?: string;
}

function errorMessage(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
    if (obj.error) return errorMessage(obj.error);
  }
  return "上游返回错误";
}

function extractStreamEvent(
  cfg: LlmConfig,
  json: Record<string, unknown>,
  model: string,
  stage?: string,
): StreamEvent {
  const format = apiFormatOf(cfg);

  if (format === "anthropic") {
    const type = String(json.type ?? "");
    if (type === "error") return { error: errorMessage(json.error ?? json) };
    if (type === "message_start") {
      const msg = json.message as Record<string, unknown> | undefined;
      return { usage: usageAnthropic(msg?.usage as Record<string, unknown> | undefined, model, 0, stage) };
    }
    if (type === "content_block_delta") {
      const d = json.delta as { type?: string; text?: string } | undefined;
      if (d?.type === "text_delta" && typeof d.text === "string") return { delta: d.text };
      return {};
    }
    if (type === "message_delta") {
      const d = json.delta as { stop_reason?: string } | undefined;
      return {
        finishReason: d?.stop_reason ? mapAnthropicStop(d.stop_reason) : undefined,
        usage: json.usage ? usageAnthropic(json.usage as Record<string, unknown>, model, 0, stage) : undefined,
      };
    }
    return {};
  }

  if (format === "gemini") {
    if (json.error) return { error: errorMessage(json.error) };
    const cand = (json.candidates as Array<Record<string, unknown>> | undefined)?.[0];
    if (!cand) return {};
    const parts = ((cand.content as Record<string, unknown> | undefined)?.parts ?? []) as Array<{
      text?: string;
    }>;
    const delta = parts.map((p) => p.text ?? "").join("");
    return {
      delta: delta || undefined,
      finishReason: cand.finishReason ? mapGeminiStop(String(cand.finishReason)) : undefined,
      usage: json.usageMetadata
        ? usageGemini(json.usageMetadata as Record<string, unknown>, model, 0, stage)
        : undefined,
    };
  }

  if (format === "openai-responses") {
    const type = String(json.type ?? "");
    if (type === "error") return { error: errorMessage(json) };
    if (type === "response.failed") {
      const r = json.response as Record<string, unknown> | undefined;
      return { error: errorMessage(r?.error ?? json) };
    }
    if (type === "response.output_text.delta" && typeof json.delta === "string") {
      return { delta: json.delta };
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const r = (json.response ?? {}) as Record<string, unknown>;
      const status = String(r.status ?? "");
      const reason = (r.incomplete_details as { reason?: string } | undefined)?.reason;
      return {
        finishReason: status === "incomplete" ? (reason === "max_output_tokens" ? "length" : "stop") : "stop",
        usage: r.usage ? usageResponses(r.usage as Record<string, unknown>, model, 0, stage) : undefined,
      };
    }
    return {};
  }

  const choices = json.choices as
    | Array<{ delta?: { content?: unknown }; finish_reason?: string }>
    | undefined;
  const delta = choices?.[0]?.delta?.content;
  const text = contentToText(delta);
  return {
    delta: text || undefined,
    finishReason: choices?.[0]?.finish_reason ?? undefined,
    usage: json.usage ? usageOpenAI(json, model, 0, stage) : undefined,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 结构化输出能力在供应商之间差异极大，而且同一个供应商的不同模型也可能不一样
 * （NVIDIA NIM 这类聚合端点尤其明显）。所以不做硬编码判断，而是：
 * 先带 JSON 指令发；如果被 400 拒绝，就去掉它重发一次。
 * 这样 jsonObject 标记可以乐观地设 true，不会因为个别模型不支持就整条链路挂掉。
 */
function isJsonModeRejection(err: unknown): boolean {
  if (!(err instanceof LlmError) || err.code !== "BAD_REQUEST") return false;
  const detail = (err.detail ?? "").toLowerCase();
  return (
    /response_format|json_object|json mode|unknown field|unrecognized|responsemimetype|text\.format|generationconfig/.test(
      detail,
    ) || detail.length === 0
  );
}

async function postJson(spec: RequestSpec, timeout: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const handle = await doFetch(spec, timeout, signal);
  try {
    const text = await readResponseText(handle, timeout, signal);
    if (!handle.res.ok) throw classifyHttp(handle.res.status, text);
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new LlmError("PARSE", "上游返回的不是 JSON（可能被网关改写）", { detail: text.slice(0, 400) });
    }
  } finally {
    handle.done();
  }
}

async function postJsonWithFallback(
  cfg: LlmConfig,
  spec: RequestSpec,
  timeout: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  try {
    return await postJson(spec, timeout, signal);
  } catch (err) {
    if (hasJsonDirective(cfg, spec.body) && isJsonModeRejection(err)) {
      stripJsonDirective(cfg, spec.body);
      return await postJson(spec, timeout, signal);
    }
    throw err;
  }
}

/** 非流式调用（结构化抽取、评审、短文本） */
export async function chat(cfg: LlmConfig, p: ChatParams): Promise<ChatResult> {
  const spec = buildRequest(cfg, p, false);
  const timeout = p.timeoutMs ?? DEFAULT_TIMEOUT;
  let lastErr: unknown;

  const attempts = Math.max(1, p.maxAttempts ?? MAX_ATTEMPTS);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const t0 = Date.now();
    try {
      const json = await postJsonWithFallback(cfg, spec, timeout, p.signal);
      const result = parseChatResponse(cfg, json, spec.model, Date.now() - t0, p.stage);
      p.onUsage?.(result);

      // 有些聚合端点会用「200 + 空内容」表示模型不可用/被限流，不当成成功；
      // 但推理型模型在小 max_tokens 下也会这样（token 全花在思考上），两者要分开报。
      if (!result.text.trim()) {
        const fin = result.finishReason || "unknown";
        if (fin === "length") {
          const rt = result.reasoningTokens ?? 0;
          const budget =
            spec.body.max_tokens ??
            spec.body.max_output_tokens ??
            (spec.body.generationConfig as Record<string, unknown> | undefined)?.maxOutputTokens ??
            "未设置";
          throw new LlmError(
            "SERVER",
            `输出被截断且没有正文：max_tokens=${String(budget)} 不够${rt ? `（其中 ${rt} 个 token 花在思考上）` : ""}。推理型模型请调大预算，或换非推理模型`,
            { retryable: false, detail: `finish_reason=length model=${spec.model}` },
          );
        }
        throw new LlmError("SERVER", "模型返回了空内容（通常是该模型暂不可用或触发限流）", {
          retryable: true,
          detail: `finish_reason=${fin} model=${spec.model}`,
        });
      }

      return result;
    } catch (err) {
      lastErr = err;
      const e = err instanceof LlmError ? err : new LlmError("UNKNOWN", String(err));
      if (e.code === "ABORTED") throw e;
      if (!e.retryable || attempt === attempts) throw e;
      await sleep(Math.min(9000, 1000 * Math.pow(3, attempt - 1)));
    }
  }
  throw lastErr;
}

export interface StreamHandle {
  text: string;
  usage: UsageInfo;
  finishReason: string;
}

/** 流式调用（正文生成）。onDelta 拿到增量文本，累计文本也在返回值里 */
export async function chatStream(
  cfg: LlmConfig,
  p: ChatParams,
  onDelta?: (delta: string, full: string) => void,
): Promise<ChatResult> {
  // 自定义端点可能不支持 SSE：关掉流式后走普通请求，一次性回调完整正文
  if (!cfg.caps.stream) {
    const r = await chat(cfg, p);
    if (r.text) onDelta?.(r.text, r.text);
    return r;
  }
  const spec = buildRequest(cfg, p, true);
  const timeout = p.timeoutMs ?? 300_000;
  const t0 = Date.now();

  let handle = await doFetch(spec, timeout, p.signal);
  if (!handle.res.ok) {
    let text: string;
    try {
      text = await readResponseText(handle, timeout, p.signal);
    } finally {
      handle.done();
    }
    const e = classifyHttp(handle.res.status, text);
    if (hasJsonDirective(cfg, spec.body) && isJsonModeRejection(e)) {
      // 流式也要能降级：个别模型不接受 JSON 指令
      stripJsonDirective(cfg, spec.body);
      handle = await doFetch(spec, timeout, p.signal);
      if (!handle.res.ok) {
        let text2: string;
        try {
          text2 = await readResponseText(handle, timeout, p.signal);
        } finally {
          handle.done();
        }
        throw classifyHttp(handle.res.status, text2);
      }
    } else {
      throw e;
    }
  }
  const res = handle.res;
  if (!res.body) {
    handle.done();
    throw new LlmError("NETWORK", "响应没有 body，无法流式读取");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  let finishReason = "stop";
  let usage: UsageInfo = {
    model: spec.model,
    promptTokens: 0,
    completionTokens: 0,
    latencyMs: 0,
    stage: p.stage,
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let json: Record<string, unknown>;
          try {
            json = JSON.parse(payload) as Record<string, unknown>;
          } catch {
            continue;
          }
          const evt = extractStreamEvent(cfg, json, spec.model, p.stage);
          if (evt.error) throw new LlmError("SERVER", evt.error, { retryable: false });
          if (evt.delta) {
            full += evt.delta;
            onDelta?.(evt.delta, full);
          }
          if (evt.finishReason) finishReason = evt.finishReason;
          if (evt.usage) usage = mergeUsage(usage, evt.usage);
        }
      }
    }
  } catch (err) {
    throw bodyReadError(err, timeout, p.signal);
  } finally {
    handle.done();
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  const finalUsage: UsageInfo = {
    ...usage,
    latencyMs: Date.now() - t0,
    completionTokens: usage.completionTokens || estimateTokens(full),
    stage: p.stage,
  };
  p.onUsage?.(finalUsage);
  return { ...finalUsage, text: full, finishReason };
}

/**
 * 连通性测试。
 * 注意：不能只给 8 个 token——推理型模型（kimi-k3.1 / nemotron-ultra / glm 系）
 * 会把 token 全花在思考上，正文为空，于是明明能连却被判失败。
 * 这里给足预算；仍然没有可见内容时，按「可达但静默」处理，而不是报错。
 */
export async function testConnection(
  cfg: LlmConfig,
): Promise<{ ok: boolean; ms: number; model: string; reply?: string; error?: string; note?: string }> {
  const t0 = Date.now();
  try {
    const r = await chat(cfg, {
      messages: [{ role: "user", content: "只回复两个字：可用" }],
      maxTokens: 1024,
      temperature: 0,
      // 31B 这类慢模型冷启动可能 40s+，45s 会把「能用」误判成超时
      timeoutMs: 120_000,
      maxAttempts: 1,
      stage: "config.test",
    });
    const reply = r.text.trim();
    return {
      ok: true,
      ms: Date.now() - t0,
      model: r.model,
      reply: reply || "（模型有响应但没给可见正文，可能是推理型，连接本身正常）",
      note: reply ? undefined : "reasoning-model",
    };
  } catch (err) {
    const e = err instanceof LlmError ? err : new LlmError("UNKNOWN", String(err));
    // 截断但确实有响应，说明连通性没问题
    if (e.message.includes("输出被截断且没有正文")) {
      return {
        ok: true,
        ms: Date.now() - t0,
        model: cfg.model,
        reply: "（有响应但正文被 token 预算吃掉了，连接正常）",
        note: "reasoning-model",
      };
    }
    return { ok: false, ms: Date.now() - t0, model: cfg.model, error: `${e.code}: ${e.message}` };
  }
}
