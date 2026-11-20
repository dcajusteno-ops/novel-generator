import { configView, getLlmConfig, resolveApiKeyForSlot, saveLlmConfig } from "@/core/config/store";
import { ulid } from "@/core/util/id";
import {
  ALL_PROVIDER_PRESETS,
  CUSTOM_PROFILE,
  PROVIDER_PRESETS,
  STAGE_MODEL_GROUPS,
  keySlotOf,
  normalizeApiFormat,
  normalizeAuth,
  mergeCaps,
  presetApiFormat,
  presetToConfig,
  sanitizeCustomProviders,
  sanitizeHeaders,
  type CustomProvider,
  type LlmConfig,
  type ProviderCaps,
} from "@/core/llm/providers";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return ok({ ...configView(), presets: ALL_PROVIDER_PRESETS });
  } catch (e) {
    return handleError(e);
  }
}

interface PutBody {
  profileId?: string;
  label?: string;
  apiFormat?: string;
  auth?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  writerModel?: string;
  stageModels?: Record<string, string>;
  stageRoles?: Record<string, string>;
  maxContext?: number;
  caps?: Partial<ProviderCaps>;
  extraHeaders?: Record<string, string>;
  chatPath?: string;
  modelsPath?: string;
  customProviders?: unknown;
  customProviderId?: string;
  deleteCustomProviderId?: string;
  temperature?: { text?: number; json?: number };
  resetToPreset?: string;
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<PutBody>(req);
    const existing = getLlmConfig();

    if (body.resetToPreset) {
      const preset = PROVIDER_PRESETS.find((p) => p.id === body.resetToPreset);
      if (!preset) return fail("UNKNOWN_PRESET", `未知模板：${body.resetToPreset}`, 400);
      const slot = keySlotOf(preset.id, preset.baseUrl);
      const key =
        existing?.apiKeys?.[slot] ??
        (existing && keySlotOf(existing.profileId, existing.baseUrl) === slot ? existing.apiKey : "");
      const cfg = presetToConfig(preset, key);
      cfg.apiKeys = { ...(existing?.apiKeys ?? {}) };
      if (key) cfg.apiKeys[slot] = key;
      cfg.customProviders = existing?.customProviders;
      cfg.customProviderId = undefined;
      saveLlmConfig(cfg);
      return ok(configView());
    }

    const baseUrl = (body.baseUrl ?? "").trim();
    const model = (body.model ?? "").trim();
    if (!baseUrl) return fail("INVALID", "baseUrl 不能为空", 422);
    if (!model) return fail("INVALID", "模型名不能为空", 422);

    const preset =
      body.profileId === "custom"
        ? CUSTOM_PROFILE
        : (PROVIDER_PRESETS.find((p) => p.id === body.profileId) ??
          PROVIDER_PRESETS.find((p) => baseUrl.startsWith(p.baseUrl)) ??
          CUSTOM_PROFILE);

    // 每个平台一个 Key 槽：新 Key 只写当前平台，其它平台的 Key 不参与、不覆盖
    const { apiKey, apiKeys } = resolveApiKeyForSlot(existing, preset.id, baseUrl, body.apiKey ?? "");

    // 只接受已知 stage 组，空值表示回落到主线模型
    const stageModels: Record<string, string> = {};
    if (body.stageModels && typeof body.stageModels === "object" && !Array.isArray(body.stageModels)) {
      for (const g of STAGE_MODEL_GROUPS) {
        const v = body.stageModels[g.id];
        if (typeof v === "string" && v.trim()) stageModels[g.id] = v.trim().slice(0, 200);
      }
    }

    const stageRoles: Record<string, string> = {};
    if (body.stageRoles && typeof body.stageRoles === "object" && !Array.isArray(body.stageRoles)) {
      for (const g of STAGE_MODEL_GROUPS) {
        const v = body.stageRoles[g.id];
        if (typeof v === "string" && v.trim()) stageRoles[g.id] = v.trim().slice(0, 1000);
      }
    }

    const caps: ProviderCaps = mergeCaps(preset.caps, body.caps);
    const apiFormat = normalizeApiFormat(body.apiFormat) ?? preset.apiFormat ?? presetApiFormat(preset.id);
    const auth = normalizeAuth(body.auth) ?? preset.auth;
    const maxContext = Number(body.maxContext ?? preset.maxContext);
    const chatPath = (body.chatPath ?? "").trim().slice(0, 300) || undefined;
    const modelsPath = (body.modelsPath ?? "").trim().slice(0, 300) || undefined;
    const extraHeaders =
      sanitizeHeaders(body.extraHeaders) ?? (preset.id === "custom" ? undefined : preset.extraHeaders);
    const fallbackLabel = (() => {
      try {
        return new URL(baseUrl).host;
      } catch {
        return "自定义平台";
      }
    })();
    const label = (body.label ?? "").trim().slice(0, 60) || (preset.id === "custom" ? fallbackLabel : preset.label);

    let customProviders =
      body.customProviders !== undefined
        ? sanitizeCustomProviders(body.customProviders)
        : existing?.customProviders;
    let customProviderId = (body.customProviderId ?? "").trim().slice(0, 60) || undefined;

    if (body.deleteCustomProviderId) {
      const del = body.deleteCustomProviderId.trim().slice(0, 60);
      customProviders = (customProviders ?? []).filter((p) => p.id !== del);
      if (customProviderId === del) customProviderId = undefined;
    }

    if (preset.id === "custom") {
      // 保存当前自定义平台：没有 id 就新建一个，有 id 就更新同一条
      if (!customProviderId) customProviderId = `cp_${ulid()}`;
      const list = [...(customProviders ?? [])];
      const idx = list.findIndex((p) => p.id === customProviderId);
      const entry: CustomProvider = {
        id: customProviderId,
        label,
        baseUrl,
        apiFormat,
        auth,
        model,
        maxContext,
        caps,
        extraHeaders,
        chatPath,
        modelsPath,
        createdAt: idx >= 0 ? (list[idx]?.createdAt ?? Date.now()) : Date.now(),
      };
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
      customProviders = list.slice(0, 20);
    } else {
      customProviderId = undefined;
    }

    const cfg: LlmConfig = {
      profileId: preset.id,
      label,
      apiFormat,
      auth,
      baseUrl,
      apiKey,
      apiKeys,
      model,
      writerModel: (body.writerModel ?? "").trim(),
      stageModels,
      stageRoles,
      maxContext,
      caps,
      temperature: {
        text: Number(body.temperature?.text ?? 0.85),
        json: Number(body.temperature?.json ?? 0.4),
      },
      extraHeaders,
      chatPath,
      modelsPath,
      customProviders,
      customProviderId,
    };
    saveLlmConfig(cfg);
    return ok(configView());
  } catch (e) {
    return handleError(e);
  }
}
