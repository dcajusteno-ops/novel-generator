import { configView, getLlmConfig, resolveApiKeyForSlot, saveLlmConfig } from "@/core/config/store";
import { testConnection } from "@/core/llm/client";
import {
  CUSTOM_PROFILE,
  PROVIDER_PRESETS,
  keySlotOf,
  mergeCaps,
  normalizeApiFormat,
  normalizeAuth,
  presetApiFormat,
  presetToConfig,
  sanitizeHeaders,
  type LlmConfig,
  type ProviderCaps,
} from "@/core/llm/providers";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface TestBody {
  /** 先测再存：可以直接传一整套待测参数 */
  profileId?: string;
  label?: string;
  apiFormat?: string;
  auth?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  maxContext?: number;
  caps?: Partial<ProviderCaps>;
  extraHeaders?: Record<string, string>;
  chatPath?: string;
  modelsPath?: string;
  customProviderId?: string;
}

export async function POST(req: Request) {
  try {
    const body = await readJson<TestBody>(req);
    const existing = getLlmConfig();
    let cfg: LlmConfig | null = existing;

    if (body.baseUrl && body.model) {
      const preset =
        body.profileId === "custom"
          ? CUSTOM_PROFILE
          : (PROVIDER_PRESETS.find((p) => p.id === body.profileId) ??
            PROVIDER_PRESETS.find((p) => body.baseUrl!.startsWith(p.baseUrl)) ??
            CUSTOM_PROFILE);
      // 只取当前平台的 Key；测试新平台时绝不把上一家的 Key 带过去
      const { apiKey, apiKeys } = resolveApiKeyForSlot(existing, preset.id, body.baseUrl, body.apiKey ?? "");
      const sameSlot = Boolean(
        existing && keySlotOf(existing.profileId, existing.baseUrl) === keySlotOf(preset.id, body.baseUrl),
      );
      cfg = {
        ...presetToConfig(preset, apiKey),
        // 同一个平台再测试时，不要把已配置的分阶段模型/身份/温度清空
        ...(sameSlot && existing
          ? {
              writerModel: existing.writerModel,
              stageModels: existing.stageModels,
              stageRoles: existing.stageRoles,
              temperature: existing.temperature,
            }
          : {}),
        label: (body.label ?? "").trim().slice(0, 60) || (preset.id === "custom" ? "" : preset.label),
        apiFormat: normalizeApiFormat(body.apiFormat) ?? preset.apiFormat ?? presetApiFormat(preset.id),
        auth: normalizeAuth(body.auth) ?? preset.auth,
        baseUrl: body.baseUrl,
        apiKey,
        apiKeys,
        model: body.model,
        maxContext: Number(body.maxContext ?? preset.maxContext),
        caps: mergeCaps(preset.caps, body.caps),
        extraHeaders:
          sanitizeHeaders(body.extraHeaders) ?? (preset.id === "custom" ? undefined : preset.extraHeaders),
        chatPath: (body.chatPath ?? "").trim().slice(0, 300) || undefined,
        modelsPath: (body.modelsPath ?? "").trim().slice(0, 300) || undefined,
        customProviders: existing?.customProviders,
        customProviderId:
          preset.id === "custom"
            ? body.customProviderId && existing?.customProviders?.some((p) => p.id === body.customProviderId)
              ? body.customProviderId
              : existing?.customProviderId
            : undefined,
      };
    }

    if (!cfg) return fail("NOT_CONFIGURED", "还没有配置模型，请先填写并保存", 412);

    // 先存再测：用户刚填的 Key 不能因为测试失败就丢掉
    const willSave = Boolean(body.baseUrl && body.model);
    if (willSave) saveLlmConfig(cfg);

    const result = await testConnection(cfg);
    return ok({
      ...result,
      saved: willSave,
      keySlots: willSave ? configView().keySlots : undefined,
    });
  } catch (e) {
    return handleError(e);
  }
}
