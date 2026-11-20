import { getLlmConfig } from "@/core/config/store";
import {
  DEFAULT_LLM_CONFIG,
  keySlotOf,
  normalizeApiFormat,
  normalizeAuth,
  requestHeadersFor,
  sanitizeHeaders,
  type ApiFormat,
  type LlmConfig,
} from "@/core/llm/providers";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Body {
  baseUrl?: string;
  apiKey?: string;
  /** 关心的关键字，用来把上千个模型收敛成能用的几十个 */
  filter?: string;
  apiFormat?: string;
  auth?: string;
  extraHeaders?: Record<string, string>;
  modelsPath?: string;
  /** 用于识别 OpenCode 这类带免费标记的目录 */
  presetId?: string;
  /** OpenCode 默认只看免费模型；其它平台忽略 */
  freeOnly?: boolean;
}

interface RawModel {
  id?: string;
  name?: string;
  cost?: {
    text?: {
      input?: { price?: number; cache?: { read?: number; write?: number } };
      output?: { price?: number };
    };
  };
  api?: Record<string, { base_url?: string }>;
  limit?: { context?: number };
}

interface ModelItem {
  id: string;
  name?: string;
  /** true=免费；false=付费；undefined=平台未提供价格信息 */
  free?: boolean;
  apiFormat?: ApiFormat;
  context?: number;
}

const FORMAT_BY_API: Record<string, ApiFormat> = {
  "chat-completions": "openai",
  responses: "openai-responses",
  messages: "anthropic",
  "generate-content": "gemini",
};

function openCodeItem(m: RawModel): ModelItem | null {
  if (typeof m.id !== "string" || !m.id) return null;
  const priceIn = m.cost?.text?.input?.price;
  const priceOut = m.cost?.text?.output?.price;
  const free = priceIn === 0 && priceOut === 0 ? true : priceIn === undefined && priceOut === undefined ? undefined : false;
  const apiFormat = Object.keys(m.api ?? {})
    .map((k) => FORMAT_BY_API[k])
    .find((x): x is ApiFormat => Boolean(x));
  return { id: m.id, name: m.name, free, apiFormat, context: m.limit?.context };
}

/**
 * 拉取供应商的模型列表。
 * 聚合端点（NVIDIA NIM、OpenRouter、OpenCode Zen 这类）动辄上百个模型，且会下线、改名——
 * 让用户对着文档手打模型名是不现实的，必须能现查。
 *
 * OpenCode Zen 的 /models 还会返回价格和协议：
 * - 免费模型默认只走 chat-completions；
 * - 付费模型可能是 anthropic / responses / generate-content，前端据此自动切换 API 格式。
 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Body>(req);
    const saved = getLlmConfig();

    const baseUrl = (body.baseUrl ?? saved?.baseUrl ?? "").trim().replace(/\/+$/, "");
    const requestedProfileId = body.presetId ?? saved?.profileId ?? "custom";
    let apiKey = body.apiKey ?? "";
    if (apiKey.includes("•")) apiKey = "";
    if (!apiKey) {
      // 只取「当前请求的平台」自己的 Key，绝不把另一个平台的 Key 发过去
      apiKey =
        saved?.apiKeys?.[keySlotOf(requestedProfileId, baseUrl)] ??
        ((saved?.baseUrl ?? "").trim().replace(/\/+$/, "") === baseUrl ? saved?.apiKey ?? "" : "");
    }
    if (!baseUrl) return fail("NOT_CONFIGURED", "还没有 Base URL", 412);

    const apiFormat = normalizeApiFormat(body.apiFormat) ?? saved?.apiFormat ?? "openai";
    const auth = normalizeAuth(body.auth) ?? saved?.auth;
    const extraHeaders = sanitizeHeaders(body.extraHeaders) ?? saved?.extraHeaders;
    const modelsPath = ((body.modelsPath ?? "").trim() || saved?.modelsPath || "models").replace(/^\/+/, "");
    const url = `${baseUrl}/${modelsPath}`;
    const isOpenCode = body.presetId === "opencode" || /opencode\.ai/i.test(baseUrl);

    const cfgLike: LlmConfig = {
      ...(saved ?? DEFAULT_LLM_CONFIG),
      profileId: requestedProfileId,
      baseUrl,
      apiKey,
      apiFormat,
      auth,
      extraHeaders,
    };

    const res = await fetch(url, {
      headers: requestHeadersFor(cfgLike),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();

    if (!res.ok) {
      return fail("UPSTREAM", `上游返回 ${res.status}`, 502, {
        hint: text.slice(0, 300),
      });
    }

    let json: { data?: RawModel[]; models?: { name?: string }[] };
    try {
      json = JSON.parse(text) as { data?: RawModel[]; models?: { name?: string }[] };
    } catch {
      return fail("PARSE", "返回不是合法 JSON，该供应商可能不支持模型列表接口", 502);
    }

    const items: ModelItem[] = [];
    for (const m of json.data ?? []) {
      const item = isOpenCode ? openCodeItem(m) : typeof m.id === "string" && m.id ? { id: m.id } : null;
      if (item) items.push(item);
    }
    for (const m of json.models ?? []) {
      const id = m.name?.replace(/^models\//, "");
      if (id) items.push({ id });
    }

    const kw = (body.filter ?? "").toLowerCase();
    const byKeyword = kw
      ? items.filter((i) => i.id.toLowerCase().includes(kw) || (i.name ?? "").toLowerCase().includes(kw))
      : items;
    const freeOnly = isOpenCode ? body.freeOnly !== false : false;
    const filtered = freeOnly ? byKeyword.filter((i) => i.free === true) : byKeyword;

    const freeCount = isOpenCode ? items.filter((i) => i.free === true).length : undefined;
    const paidCount = isOpenCode ? items.filter((i) => i.free === false).length : undefined;

    return ok({
      total: items.length,
      count: filtered.length,
      models: filtered.map((i) => i.id).sort(),
      items: filtered.sort((a, b) => a.id.localeCompare(b.id)),
      freeCount,
      paidCount,
      freeOnly,
      unsupported: items.length === 0,
    });
  } catch (e) {
    return handleError(e);
  }
}
