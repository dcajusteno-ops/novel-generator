import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now } from "../util/id.ts";
import {
  DEFAULT_LLM_CONFIG,
  PROVIDER_PRESETS,
  isKeyOptional,
  keySlotOf,
  normalizeApiFormat,
  normalizeAuth,
  presetApiFormat,
  sanitizeCustomProviders,
  sanitizeHeaders,
  type CustomProvider,
  type LlmConfig,
} from "../llm/providers.ts";

const KEY = "llm";

function readRaw(db: Db): Record<string, unknown> | null {
  const row = db.prepare(`SELECT value_json FROM app_config WHERE key = ?`).get(KEY) as unknown as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function fromEnv(): LlmConfig | null {
  const baseUrl = process.env.NOVEL_LLM_BASE_URL;
  const apiKey = process.env.NOVEL_LLM_API_KEY;
  const model = process.env.NOVEL_LLM_MODEL;
  if (!baseUrl || !model) return null;
  const preset = PROVIDER_PRESETS.find((p) => baseUrl.startsWith(p.baseUrl)) ?? PROVIDER_PRESETS[0];
  const apiKeys = apiKey ? { [keySlotOf(preset.id, baseUrl)]: apiKey } : {};
  return {
    profileId: preset.id,
    apiFormat: normalizeApiFormat(process.env.NOVEL_LLM_API_FORMAT) ?? presetApiFormat(preset.id),
    auth: normalizeAuth(process.env.NOVEL_LLM_AUTH),
    baseUrl,
    apiKey: apiKey ?? "",
    apiKeys,
    model,
    writerModel: process.env.NOVEL_LLM_WRITER_MODEL ?? "",
    stageModels: {},
    stageRoles: {},
    maxContext: preset.maxContext,
    caps: { ...preset.caps },
    temperature: { ...DEFAULT_LLM_CONFIG.temperature },
  };
}

/** 落库的配置优先，其次环境变量，最后 null（未配置） */
export function getLlmConfig(db: Db = ensureMigrated()): LlmConfig | null {
  const raw = readRaw(db);
  if (raw && typeof raw.baseUrl === "string" && typeof raw.model === "string") {
    const base = DEFAULT_LLM_CONFIG;
    const caps = (raw.caps as LlmConfig["caps"]) ?? base.caps;
    const stageModels: Record<string, string> = {};
    if (raw.stageModels && typeof raw.stageModels === "object" && !Array.isArray(raw.stageModels)) {
      for (const [k, v] of Object.entries(raw.stageModels as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) stageModels[k] = v.trim().slice(0, 200);
      }
    }
    const stageRoles: Record<string, string> = {};
    if (raw.stageRoles && typeof raw.stageRoles === "object" && !Array.isArray(raw.stageRoles)) {
      for (const [k, v] of Object.entries(raw.stageRoles as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) stageRoles[k] = v.trim().slice(0, 1000);
      }
    }
    const profileId = String(raw.profileId ?? base.profileId);
    const baseUrl = String(raw.baseUrl);
    const apiKeys: Record<string, string> = {};
    if (raw.apiKeys && typeof raw.apiKeys === "object" && !Array.isArray(raw.apiKeys)) {
      for (const [k, v] of Object.entries(raw.apiKeys as Record<string, unknown>)) {
        if (typeof v !== "string" || !v.trim()) continue;
        const slot = String(k).trim().slice(0, 300);
        if (!slot) continue;
        apiKeys[slot] = v.trim().slice(0, 1000);
      }
    }
    const slot = keySlotOf(profileId, baseUrl);
    const legacyKey = String(raw.apiKey ?? "");
    if (!apiKeys[slot] && legacyKey) apiKeys[slot] = legacyKey;
    const apiKey = apiKeys[slot] ?? legacyKey;
    const customProviders = sanitizeCustomProviders(raw.customProviders);
    const customProviderId =
      typeof raw.customProviderId === "string" ? raw.customProviderId.trim().slice(0, 60) || undefined : undefined;

    return {
      profileId,
      label: typeof raw.label === "string" ? raw.label.slice(0, 80) : undefined,
      apiFormat:
        normalizeApiFormat(raw.apiFormat) ?? presetApiFormat(profileId),
      auth: normalizeAuth(raw.auth),
      baseUrl,
      apiKey,
      apiKeys,
      model: String(raw.model),
      writerModel: String(raw.writerModel ?? ""),
      stageModels,
      stageRoles,
      maxContext: Number(raw.maxContext ?? base.maxContext),
      caps,
      temperature: {
        text: Number((raw.temperature as { text?: number } | undefined)?.text ?? base.temperature.text),
        json: Number((raw.temperature as { json?: number } | undefined)?.json ?? base.temperature.json),
      },
      extraHeaders: sanitizeHeaders(raw.extraHeaders),
      chatPath:
        typeof raw.chatPath === "string" && raw.chatPath.trim()
          ? raw.chatPath.trim().slice(0, 300)
          : undefined,
      modelsPath:
        typeof raw.modelsPath === "string" && raw.modelsPath.trim()
          ? raw.modelsPath.trim().slice(0, 300)
          : undefined,
      customProviders,
      customProviderId,
    };
  }
  return fromEnv();
}

export function saveLlmConfig(cfg: LlmConfig, db: Db = ensureMigrated()): void {
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(KEY, JSON.stringify(cfg), now());
}

/**
 * 按平台解析 Key：
 * - 用户输入了新 Key → 存到当前平台的槽，其它平台的 Key 原样保留；
 * - 输入为空 / 脱敏串 → 只取当前平台的槽，绝不把上一家的 Key 带过来。
 */
export function resolveApiKeyForSlot(
  existing: LlmConfig | null,
  profileId: string,
  baseUrl: string,
  inputKey: string,
): { apiKey: string; apiKeys: Record<string, string> } {
  const apiKeys: Record<string, string> = { ...(existing?.apiKeys ?? {}) };
  if (existing?.apiKey) {
    const oldSlot = keySlotOf(existing.profileId, existing.baseUrl);
    if (!apiKeys[oldSlot]) apiKeys[oldSlot] = existing.apiKey;
  }
  const slot = keySlotOf(profileId, baseUrl);
  const trimmed = (inputKey ?? "").trim();
  const key = trimmed.includes("•") ? "" : trimmed.slice(0, 1000);
  if (key) apiKeys[slot] = key;
  return { apiKey: apiKeys[slot] ?? "", apiKeys };
}

/**
 * 生成前的唯一入口：不可用就直接抛，消息里说清缺什么。
 * 「填了 baseUrl 但没填 Key」这种情况必须当未配置处理，
 * 否则用户会收到一个莫名其妙的 401，而不是「请先填 Key」。
 */
export function requireLlm(db: Db = ensureMigrated()): LlmConfig {
  const cfg = getLlmConfig(db);
  if (!cfg) {
    throw new Error("还没有配置模型：请先到「设置」里选一个模板，填 Base URL / API Key / 模型名");
  }
  if (!cfg.apiKey.trim() && !isKeyOptional(cfg)) {
    throw new Error(`模型已选（${cfg.model}）但还没有填 API Key，请到「设置」里补上`);
  }
  return cfg;
}

/** 发给前端时必须脱敏：只留前 4 后 4 */
export function maskKey(key: string): string {
  if (!key) return "";
  if (key.length <= 10) return "••••";
  return `${key.slice(0, 4)}••••••${key.slice(-4)}`;
}

export interface ConfigView {
  configured: boolean;
  profileId: string;
  label?: string;
  apiFormat: LlmConfig["apiFormat"];
  auth?: LlmConfig["auth"];
  baseUrl: string;
  model: string;
  writerModel: string;
  stageModels: Record<string, string>;
  stageRoles: Record<string, string>;
  maxContext: number;
  apiKeyMasked: string;
  hasApiKey: boolean;
  /** 每个平台已保存 Key 的脱敏视图，键同 keySlotOf() */
  keySlots?: Record<string, string>;
  caps: LlmConfig["caps"];
  temperature: { text: number; json: number };
  extraHeaders?: Record<string, string>;
  chatPath?: string;
  modelsPath?: string;
  customProviders?: CustomProvider[];
  customProviderId?: string;
  source: "db" | "env" | "none";
}

export function configView(db: Db = ensureMigrated()): ConfigView {
  const cfg = getLlmConfig(db);
  const raw = readRaw(db);
  if (!cfg) {
    return {
      configured: false,
      profileId: DEFAULT_LLM_CONFIG.profileId,
      apiFormat: DEFAULT_LLM_CONFIG.apiFormat,
      baseUrl: DEFAULT_LLM_CONFIG.baseUrl,
      model: DEFAULT_LLM_CONFIG.model,
      writerModel: "",
      stageModels: {},
      stageRoles: {},
      maxContext: DEFAULT_LLM_CONFIG.maxContext,
      apiKeyMasked: "",
      hasApiKey: false,
      keySlots: {},
      caps: DEFAULT_LLM_CONFIG.caps,
      temperature: DEFAULT_LLM_CONFIG.temperature,
      customProviders: [],
      source: "none",
    };
  }
  const keySlots: Record<string, string> = {};
  for (const [slot, key] of Object.entries(cfg.apiKeys ?? {})) {
    if (key) keySlots[slot] = maskKey(key);
  }
  const activeSlot = keySlotOf(cfg.profileId, cfg.baseUrl);
  if (cfg.apiKey) keySlots[activeSlot] = maskKey(cfg.apiKey);

  return {
    configured: cfg.apiKey.length > 0 || isKeyOptional(cfg),
    profileId: cfg.profileId,
    label: cfg.label,
    apiFormat: cfg.apiFormat,
    auth: cfg.auth,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    writerModel: cfg.writerModel,
    stageModels: cfg.stageModels,
    stageRoles: cfg.stageRoles,
    maxContext: cfg.maxContext,
    apiKeyMasked: maskKey(cfg.apiKey),
    hasApiKey: cfg.apiKey.length > 0 || isKeyOptional(cfg),
    keySlots,
    caps: cfg.caps,
    temperature: cfg.temperature,
    extraHeaders: cfg.extraHeaders,
    chatPath: cfg.chatPath,
    modelsPath: cfg.modelsPath,
    customProviders: cfg.customProviders ?? [],
    customProviderId: cfg.customProviderId,
    source: raw ? "db" : "env",
  };
}
