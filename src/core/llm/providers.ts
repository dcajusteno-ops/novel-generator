/** 模型供应商能力矩阵：不同家的差异全部收敛到这里，业务代码不做 if(provider) 分支 */

/** 请求/响应协议。不同平台的字段名、路径、鉴权方式都不一样，接入层按这个分支。 */
export type ApiFormat = "openai" | "openai-responses" | "anthropic" | "gemini";

/** 鉴权方式。留空时按 apiFormat 自动推断。 */
export type AuthType = "bearer" | "x-api-key" | "api-key" | "x-goog-api-key" | "none";

export interface ProviderCaps {
  /** 支持 response_format={type:'json_object'} */
  jsonObject: boolean;
  /** 支持 json_schema 严格结构化输出 */
  jsonSchema: boolean;
  /** 支持 SSE 流式 */
  stream: boolean;
  /** 服务端自动前缀缓存（不需要客户端做任何事） */
  prefixCache: boolean;
  /** reasoning 模型锁死 temperature，传了会报错 */
  temperatureLocked: boolean;
  /** 支持并行 tool 调用（本项目不用，留位） */
  tools: boolean;
}

export interface ProviderProfile {
  id: string;
  label: string;
  baseUrl: string;
  defaultModel: string;
  maxContext: number;
  /** 默认协议；不填按 OpenAI Chat Completions 处理 */
  apiFormat?: ApiFormat;
  /** 默认鉴权方式；不填按 apiFormat 自动推断 */
  auth?: AuthType;
  caps: ProviderCaps;
  /** 该家常见的额外请求头 / 参数 */
  extraHeaders?: Record<string, string>;
  notes?: string;
  /** 给 UI 做候选下拉，避免手打长模型名打错（NVIDIA 的模型名尤其长） */
  modelSuggestions?: { id: string; note: string }[];
  /** Key 的形态提示，各家前缀不一样，别让用户对着 sk- 发愁 */
  keyHint?: string;
}

const DEFAULT_CAPS: ProviderCaps = {
  jsonObject: false,
  jsonSchema: false,
  stream: true,
  prefixCache: false,
  temperatureLocked: false,
  tools: true,
};

export const PROVIDER_PRESETS: ProviderProfile[] = [
  {
    id: "deepseek",
    keyHint: "sk-…（DeepSeek 开放平台的 Key）",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    maxContext: 128000,
    caps: { ...DEFAULT_CAPS, jsonObject: true, prefixCache: true },
    notes: "中文强、价格低，前缀缓存自动生效。番茄向长篇首选。",
  },
  {
    id: "glm",
    keyHint: "形如 xxxxxxxx.xxxxxxxx（智谱控制台的 API Key）",
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4.6",
    maxContext: 128000,
    caps: { ...DEFAULT_CAPS, jsonObject: true },
    notes: "国内合规、速度稳定。上下文预算按 32k 兜底更安全。",
  },
  {
    id: "openai",
    keyHint: "sk-…（或 sk-proj-…）",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    maxContext: 1047576,
    caps: { ...DEFAULT_CAPS, jsonObject: true, jsonSchema: true, prefixCache: true },
    notes: "json_schema 严格模式可用，结构化抽取最稳。",
  },
  {
    id: "nvidia",
    keyHint: "nvapi-…（build.nvidia.com 生成）",
    label: "NVIDIA NIM",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    defaultModel: "nvidia/nemotron-3.5-bolt-e4b",
    maxContext: 131072,
    caps: { ...DEFAULT_CAPS, jsonObject: true, prefixCache: false },
    notes: "build.nvidia.com 申请 nvapi- Key，免费档约 40 RPM。目录变动频繁，连不上就点「拉取可用模型」。",
    modelSuggestions: [
      { id: "nvidia/nemotron-3.5-bolt-e4b", note: "实测最快（4s），不烧思考 token，默认" },
      { id: "nvidia/nemotron-3.5-lightning-30b-a3b", note: "推理型：max_tokens 要 8k+" },
      { id: "moonshotai/kimi-k3.1-pro", note: "推理型：中文强但慢，单批可能 5 分钟+" },
      { id: "mistralai/mistral-large-4-1t-a52b", note: "非推理，实测易超时" },
      { id: "minimaxai/minimax-m3.1-flash", note: "推理型：思考 token 占比极高" },
      { id: "nvidia/nemotron-3-ultra-550b-a55b", note: "旗舰，推理型，慢但质量好" },
      { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", note: "推理型" },
      { id: "stepfun-ai/step-5-preview", note: "中文可用，偶发超时" },
    ],
  },
  {
    id: "ollama",
    keyHint: "本地模型无需填写",
    label: "Ollama 本地",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen3:8b",
    maxContext: 32768,
    caps: { ...DEFAULT_CAPS, jsonObject: false },
    notes: "无 json_object，走 format:'json' + jsonRepair 兜底。完全离线。",
  },
  {
    id: "anthropic",
    keyHint: "sk-ant-…（Anthropic Console）",
    label: "Anthropic Claude",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    maxContext: 200000,
    apiFormat: "anthropic",
    caps: { ...DEFAULT_CAPS, jsonObject: false },
    notes: "原生 Messages API：system 单独传、max_tokens 必填、x-api-key 鉴权，适配器已处理。",
  },
  {
    id: "gemini",
    keyHint: "AIza…（Google AI Studio）",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    maxContext: 1048576,
    apiFormat: "gemini",
    caps: { ...DEFAULT_CAPS, jsonObject: true },
    notes: "原生 generateContent API，SSE 流式；JSON 模式映射为 responseMimeType。模型名可点「拉取可用模型」。",
  },
  {
    id: "openrouter",
    keyHint: "sk-or-v1-…（OpenRouter Keys）",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4.5",
    maxContext: 200000,
    caps: { ...DEFAULT_CAPS, jsonObject: true },
    extraHeaders: { "HTTP-Referer": "http://localhost:3210", "X-Title": "Novel Generator" },
    notes: "OpenAI 兼容聚合端点，模型名带厂商前缀；以「拉取可用模型」为准。",
  },
  {
    id: "siliconflow",
    keyHint: "sk-…（硅基流动控制台）",
    label: "硅基流动",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "deepseek-ai/DeepSeek-V3.2",
    maxContext: 128000,
    caps: { ...DEFAULT_CAPS, jsonObject: true },
    notes: "OpenAI 兼容，模型名带厂商前缀；模型目录变动后点「拉取可用模型」。",
  },
  {
    id: "opencode",
    keyHint: "OpenCode Zen API Key（opencode.ai/auth 获取）",
    label: "OpenCode Zen",
    baseUrl: "https://opencode.ai/zen/v1",
    defaultModel: "deepseek-v4.1-flash-free",
    maxContext: 200000,
    apiFormat: "openai",
    auth: "bearer",
    caps: { ...DEFAULT_CAPS, jsonObject: true },
    notes: "内置免费模型；模型列表默认只显示免费模型。选付费 Claude/Gemini/GPT 模型会自动切换协议，统一用 Bearer Key。",
    modelSuggestions: [
      { id: "deepseek-v4.1-flash-free", note: "免费，中文强，默认" },
      { id: "glm-5.3-flash-free", note: "免费，智谱系" },
      { id: "mimo-v2.6-flash-free", note: "免费，多模态" },
      { id: "nemotron-3.5-lightning-free", note: "免费，速度快" },
      { id: "big-pickle", note: "免费，推理型" },
    ],
  },
];

/** 自定义平台：任意端点，协议、鉴权、路径、请求头都可以自己定 */
export const CUSTOM_PROFILE: ProviderProfile = {
  id: "custom",
  label: "自定义平台",
  baseUrl: "",
  defaultModel: "",
  maxContext: 128000,
  apiFormat: "openai",
  caps: { ...DEFAULT_CAPS, jsonObject: true },
  notes: "接任意端点：选 API 格式，填 Base URL / 模型名，按需改认证头、路径和额外请求头。",
  keyHint: "按平台要求填写；本地或无鉴权端点可留空",
};

/** 设置页展示用：内置模板 + 自定义平台 */
export const ALL_PROVIDER_PRESETS: ProviderProfile[] = [...PROVIDER_PRESETS, CUSTOM_PROFILE];

export interface CustomProvider {
  id: string;
  label: string;
  baseUrl: string;
  apiFormat: ApiFormat;
  auth?: AuthType;
  model: string;
  maxContext: number;
  caps: ProviderCaps;
  extraHeaders?: Record<string, string>;
  chatPath?: string;
  modelsPath?: string;
  createdAt: number;
}

export interface LlmConfig {
  profileId: string;
  /** 自定义平台的显示名；内置模板留空 */
  label?: string;
  /** 请求/响应协议 */
  apiFormat: ApiFormat;
  baseUrl: string;
  apiKey: string;
  /** 每个平台各自的 Key；键由 keySlotOf() 生成，避免切换平台时互相覆盖 */
  apiKeys?: Record<string, string>;
  /** 主线模型：大纲 / 评审 / 总览 */
  model: string;
  /** 正文模型：可填更便宜的；留空则复用 model */
  writerModel: string;
  /** 分阶段模型覆盖：key 见 STAGE_MODEL_GROUPS，空对象表示全部用主线模型 */
  stageModels: Record<string, string>;
  /** 分阶段身份/职责：注入到 system prompt 开头，约束这个阶段该做什么 */
  stageRoles: Record<string, string>;
  maxContext: number;
  caps: ProviderCaps;
  temperature: { text: number; json: number };
  /** 鉴权方式；留空按 apiFormat 自动推断 */
  auth?: AuthType;
  /** 额外请求头（自定义平台 / 代理 / 统计头） */
  extraHeaders?: Record<string, string>;
  /** 覆盖聊天路径（相对 Base URL），如 Azure 的 deployments/xxx/chat/completions?api-version=… */
  chatPath?: string;
  /** 覆盖模型列表路径，如 models */
  modelsPath?: string;
  /** 已保存的自定义平台（可多个） */
  customProviders?: CustomProvider[];
  /** 当前使用的自定义平台 id（profileId=custom 时有效） */
  customProviderId?: string;
}

export interface StageModelGroup {
  id: string;
  label: string;
  desc: string;
  prefixes: string[];
}

/** UI 展示顺序 = 流程顺序。id 同时是 stageModels 的 key */
export const STAGE_MODEL_GROUPS: StageModelGroup[] = [
  { id: "overview", label: "总览 13 块", desc: "书名、简介、世界观、力量体系、人物、金手指", prefixes: ["overview"] },
  { id: "opening.plan", label: "开篇方案", desc: "黄金三章节拍表与开篇契约", prefixes: ["opening.plan"] },
  { id: "outline", label: "全书大纲", desc: "一句话故事、三幕、卷骨架、伏笔计划", prefixes: ["outline"] },
  { id: "volume", label: "卷纲", desc: "逐卷目标、冲突、节拍、高潮与代价", prefixes: ["volume"] },
  { id: "chapter.outline", label: "章纲", desc: "每章目标、场景、钩子、必达点", prefixes: ["chapter.outline"] },
  { id: "chapter", label: "正文", desc: "逐章续写与补字", prefixes: ["chapter.write", "chapter.continue"] },
  {
    id: "summary",
    label: "摘要 / 状态卡",
    desc: "l1 / l2 双档摘要、状态卡抽取（自动巡航每章都要跑，换快模型能明显提升巡航速度）",
    prefixes: ["chapter.summary", "chapter.digest", "state.extract"],
  },
  { id: "deslop", label: "去 AI 味", desc: "四遍改写，不改变情节", prefixes: ["chapter.deslop"] },
  {
    id: "chapter.revise",
    label: "修复",
    desc: "按检测问题/建议做最小修订，保持剧情与断章",
    prefixes: ["chapter.revise"],
  },
  { id: "canon", label: "开篇契约", desc: "从正文抽取锁定事实", prefixes: ["opening.canon"] },
  { id: "trends", label: "题材风向", desc: "联网检索后的题材方向整理", prefixes: ["trends"] },
  { id: "brief", label: "立项推荐", desc: "方向/配方推荐", prefixes: ["brief"] },
];

/** 把动态 stage（chapter.write.7 / chapter.outline.12-21）归到可配置的组 */
export function modelStageKey(stage: string | undefined): string | null {
  if (!stage) return null;
  for (const g of STAGE_MODEL_GROUPS) {
    if (g.prefixes.some((p) => stage === p || stage.startsWith(`${p}.`))) return g.id;
  }
  return null;
}

export const DEFAULT_LLM_CONFIG: LlmConfig = {
  profileId: "deepseek",
  apiFormat: "openai",
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "",
  model: "deepseek-chat",
  writerModel: "",
  stageModels: {},
  stageRoles: {},
  maxContext: 128000,
  caps: PROVIDER_PRESETS[0].caps,
  temperature: { text: 0.85, json: 0.4 },
};

export function presetToConfig(preset: ProviderProfile, apiKey = ""): LlmConfig {
  return {
    profileId: preset.id,
    label: preset.id === "custom" ? "" : preset.label,
    apiFormat: preset.apiFormat ?? "openai",
    auth: preset.auth,
    baseUrl: preset.baseUrl,
    apiKey,
    model: preset.defaultModel,
    writerModel: "",
    stageModels: {},
    stageRoles: {},
    maxContext: preset.maxContext,
    caps: { ...preset.caps },
    temperature: { text: 0.85, json: 0.4 },
    extraHeaders: preset.extraHeaders ? { ...preset.extraHeaders } : undefined,
  };
}

export function apiFormatOf(cfg: Pick<LlmConfig, "apiFormat">): ApiFormat {
  return cfg.apiFormat ?? "openai";
}

/**
 * API Key 分槽：
 * - 内置平台按 profileId 区分（nvidia / opencode / anthropic…）
 * - 自定义平台按 Base URL 区分，允许接多个自建端点
 */
export function keySlotOf(profileId: string, baseUrl: string): string {
  const base = (baseUrl ?? "").trim().replace(/\/+$/, "").toLowerCase();
  return profileId === "custom" ? `custom:${base}` : profileId;
}

export function normalizeApiFormat(v: unknown): ApiFormat | undefined {
  return v === "openai" || v === "openai-responses" || v === "anthropic" || v === "gemini" ? v : undefined;
}

export function normalizeAuth(v: unknown): AuthType | undefined {
  return v === "bearer" || v === "x-api-key" || v === "api-key" || v === "x-goog-api-key" || v === "none"
    ? v
    : undefined;
}

export function sanitizeHeaders(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(v as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key || key.length > 80 || typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (!value || value.length > 1000) continue;
    out[key] = value;
    if (Object.keys(out).length >= 30) break;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function presetApiFormat(profileId: string): ApiFormat {
  return ALL_PROVIDER_PRESETS.find((p) => p.id === profileId)?.apiFormat ?? "openai";
}

export function mergeCaps(base: ProviderCaps, overrides?: Partial<ProviderCaps>): ProviderCaps {
  const caps = { ...base };
  if (overrides && typeof overrides === "object") {
    for (const key of ["jsonObject", "jsonSchema", "stream", "prefixCache", "temperatureLocked", "tools"] as const) {
      if (typeof overrides[key] === "boolean") caps[key] = overrides[key]!;
    }
  }
  return caps;
}

/** 自定义平台列表的落库清洗：不接收 Key，Key 统一走 apiKeys 分槽 */
export function sanitizeCustomProviders(v: unknown): CustomProvider[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  const out: CustomProvider[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const p = raw as Record<string, unknown>;
    const id = typeof p.id === "string" ? p.id.trim().slice(0, 60) : "";
    const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.trim().slice(0, 300) : "";
    const model = typeof p.model === "string" ? p.model.trim().slice(0, 200) : "";
    if (!id || !baseUrl || !model || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: typeof p.label === "string" ? p.label.trim().slice(0, 60) || id : id,
      baseUrl,
      apiFormat: normalizeApiFormat(p.apiFormat) ?? "openai",
      auth: normalizeAuth(p.auth),
      model,
      maxContext: Math.max(1024, Math.min(10_000_000, Number(p.maxContext ?? 128000))),
      caps: mergeCaps(DEFAULT_CAPS, p.caps as Partial<ProviderCaps> | undefined),
      extraHeaders: sanitizeHeaders(p.extraHeaders),
      chatPath: typeof p.chatPath === "string" ? p.chatPath.trim().slice(0, 300) || undefined : undefined,
      modelsPath: typeof p.modelsPath === "string" ? p.modelsPath.trim().slice(0, 300) || undefined : undefined,
      createdAt: Number(p.createdAt ?? Date.now()),
    });
    if (out.length >= 20) break;
  }
  return out;
}

export function defaultAuthFor(format: ApiFormat): AuthType {
  if (format === "anthropic") return "x-api-key";
  if (format === "gemini") return "x-goog-api-key";
  return "bearer";
}

/** 本地 / 无鉴权端点不强制填 Key */
export function isKeyOptional(cfg: Pick<LlmConfig, "profileId" | "auth" | "baseUrl">): boolean {
  if (cfg.profileId === "ollama") return true;
  if (cfg.auth === "none") return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(cfg.baseUrl);
}

export function authHeadersFor(cfg: LlmConfig): Record<string, string> {
  const key = (cfg.apiKey ?? "").trim();
  const auth = cfg.auth ?? defaultAuthFor(apiFormatOf(cfg));
  if (auth === "none") return {};
  if (!key) {
    // Ollama 的 OpenAI 兼容端点接受任意 Bearer；其它平台没 Key 就别装样子
    return cfg.profileId === "ollama" && auth === "bearer" ? { authorization: "Bearer ollama" } : {};
  }
  if (auth === "x-api-key") return { "x-api-key": key };
  if (auth === "api-key") return { "api-key": key };
  if (auth === "x-goog-api-key") return { "x-goog-api-key": key };
  return { authorization: `Bearer ${key}` };
}

export function requestHeadersFor(cfg: LlmConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...authHeadersFor(cfg),
  };
  if (apiFormatOf(cfg) === "anthropic") headers["anthropic-version"] = "2023-06-01";
  for (const [k, v] of Object.entries(cfg.extraHeaders ?? {})) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    headers[key] = v;
  }
  return headers;
}

export function isConfigUsable(cfg: LlmConfig | null): boolean {
  if (!cfg) return false;
  if (!cfg.baseUrl || !cfg.model) return false;
  return isKeyOptional(cfg) || cfg.apiKey.trim().length > 0;
}

export function writerModelOf(cfg: LlmConfig): string {
  return cfg.writerModel.trim() || cfg.model;
}
