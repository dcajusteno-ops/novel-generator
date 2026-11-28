"use client";

import Link from "next/link";

import { PageHeader, Panel } from "@/components/ui/primitives";
import { useEffect, useState } from "react";
import { STAGE_MODEL_GROUPS, keySlotOf, type ApiFormat, type AuthType, type CustomProvider } from "@/core/llm/providers";
import { ROLE_PRESETS, defaultRoleText, roleText, DEFAULT_ROLE_BY_STAGE, type RoleCategory } from "@/core/llm/rolePresets";

interface Caps {
  jsonObject: boolean;
  jsonSchema: boolean;
  stream: boolean;
  prefixCache: boolean;
  temperatureLocked: boolean;
}
interface ConfigView {
  configured: boolean;
  profileId: string;
  label?: string;
  apiFormat: ApiFormat;
  auth?: AuthType;
  baseUrl: string;
  model: string;
  writerModel: string;
  stageModels: Record<string, string>;
  stageRoles: Record<string, string>;
  maxContext: number;
  apiKeyMasked: string;
  hasApiKey: boolean;
  keySlots?: Record<string, string>;
  customProviders?: CustomProvider[];
  customProviderId?: string;
  caps: Caps;
  temperature: { text: number; json: number };
  extraHeaders?: Record<string, string>;
  chatPath?: string;
  modelsPath?: string;
  source: "db" | "env" | "none";
}
interface Preset {
  id: string;
  label: string;
  baseUrl: string;
  defaultModel: string;
  maxContext: number;
  apiFormat?: ApiFormat;
  auth?: AuthType;
  caps: Caps;
  notes?: string;
  modelSuggestions?: { id: string; note: string }[];
  keyHint?: string;
}

interface LiveModel {
  id: string;
  name?: string;
  free?: boolean;
  apiFormat?: ApiFormat;
  context?: number;
}

type TestState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "ok"; ms: number; reply?: string }
  | { kind: "fail"; message: string };

const ROLE_CATEGORY_ORDER: RoleCategory[] = ["策划", "结构", "写作", "编辑", "审校"];

const API_FORMAT_OPTIONS: { value: ApiFormat; label: string; hint: string }[] = [
  { value: "openai", label: "OpenAI Chat Completions", hint: "兼容性最广：DeepSeek / GLM / OpenRouter / 硅基流动 / Ollama / Azure 等" },
  { value: "openai-responses", label: "OpenAI Responses API", hint: "OpenAI 新版 /responses 接口，支持 output_text 与流式事件" },
  { value: "anthropic", label: "Anthropic Messages", hint: "Claude 原生协议：system 独立、max_tokens 必填、x-api-key 鉴权" },
  { value: "gemini", label: "Google Gemini generateContent", hint: "Gemini 原生协议：contents / systemInstruction / SSE 流式" },
];

const AUTH_OPTIONS: { value: "" | AuthType; label: string }[] = [
  { value: "", label: "自动（按 API 格式推断）" },
  { value: "bearer", label: "Authorization: Bearer" },
  { value: "x-api-key", label: "x-api-key" },
  { value: "api-key", label: "api-key（Azure）" },
  { value: "x-goog-api-key", label: "x-goog-api-key（Gemini）" },
  { value: "none", label: "无鉴权（本地 / 内网）" },
];

const DEFAULT_CAPS: Caps = {
  jsonObject: true,
  jsonSchema: false,
  stream: true,
  prefixCache: false,
  temperatureLocked: false,
};

function defaultCapsFor(format: ApiFormat): Caps {
  return { ...DEFAULT_CAPS, jsonObject: format !== "anthropic" };
}

function parseHeadersText(text: string): { ok: true; value?: Record<string, string> } | { ok: false; error: string } {
  const t = text.trim();
  if (!t) return { ok: true };
  try {
    const v = JSON.parse(t) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      return { ok: false, error: "额外请求头必须是 JSON 对象，例如 {\"HTTP-Referer\":\"https://example.com\"}" };
    }
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val !== "string") return { ok: false, error: `请求头 ${k} 的值必须是字符串` };
      out[k] = val;
    }
    return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
  } catch (e) {
    return { ok: false, error: `请求头 JSON 解析失败：${(e as Error).message}` };
  }
}

function headersToText(headers?: Record<string, string>): string {
  return headers && Object.keys(headers).length > 0 ? JSON.stringify(headers, null, 2) : "";
}

export default function SettingsPage() {
  const [view, setView] = useState<ConfigView | null>(null);
  const [keySlots, setKeySlots] = useState<Record<string, string>>({});
  const [customProviders, setCustomProviders] = useState<CustomProvider[]>([]);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [form, setForm] = useState({
    profileId: "deepseek",
    customProviderId: "",
    label: "",
    apiFormat: "openai" as ApiFormat,
    auth: "" as "" | AuthType,
    baseUrl: "",
    apiKey: "",
    model: "",
    writerModel: "",
    maxContext: 128000,
    tempText: 0.85,
    tempJson: 0.4,
    chatPath: "",
    modelsPath: "",
    extraHeaders: "",
  });
  const [caps, setCaps] = useState<Caps>(DEFAULT_CAPS);
  const [stageModels, setStageModels] = useState<Record<string, string>>({});
  const [stageRoles, setStageRoles] = useState<Record<string, string>>({});
  const [stageRolePreset, setStageRolePreset] = useState<Record<string, string>>({});
  const [stageCustom, setStageCustom] = useState<Record<string, boolean>>({});
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [liveModels, setLiveModels] = useState<string[]>([]);
  const [liveModelItems, setLiveModelItems] = useState<LiveModel[]>([]);
  const [freeOnly, setFreeOnly] = useState(true);
  const [fetchingModels, setFetchingModels] = useState(false);

  useEffect(() => {
    void (async () => {
      const res = await fetch("/api/config", { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: ConfigView & { presets: Preset[] } };
      if (!json.ok || !json.data) return;
      setView(json.data);
      setPresets(json.data.presets ?? []);
      setKeySlots(json.data.keySlots ?? {});
      setCustomProviders(json.data.customProviders ?? []);
      setForm({
        profileId: json.data.profileId,
        customProviderId: json.data.customProviderId ?? "",
        label: json.data.label ?? "",
        apiFormat: json.data.apiFormat ?? "openai",
        auth: json.data.auth ?? "",
        baseUrl: json.data.baseUrl,
        apiKey: "",
        model: json.data.model,
        writerModel: json.data.writerModel,
        maxContext: json.data.maxContext,
        tempText: json.data.temperature.text,
        tempJson: json.data.temperature.json,
        chatPath: json.data.chatPath ?? "",
        modelsPath: json.data.modelsPath ?? "",
        extraHeaders: headersToText(json.data.extraHeaders),
      });
      setCaps(json.data.caps ?? DEFAULT_CAPS);
      setStageModels(json.data.stageModels ?? {});
      // 没有自定义身份的阶段默认选中「通用」模板，并填入对应职责
      const savedRoles = json.data.stageRoles ?? {};
      const derivedRoles: Record<string, string> = { ...savedRoles };
      const derivedPresets: Record<string, string> = {};
      for (const g of STAGE_MODEL_GROUPS) {
        const list = ROLE_PRESETS[g.id] ?? [];
        if (list.length === 0) continue;
        const saved = (savedRoles[g.id] ?? "").trim();
        if (saved) {
          derivedPresets[g.id] = list.find((p) => p.text === saved)?.id ?? "";
          continue;
        }
        const def = list.find((p) => p.id === DEFAULT_ROLE_BY_STAGE[g.id]) ?? list[0];
        derivedPresets[g.id] = def.id;
        derivedRoles[g.id] = def.text;
      }
      setStageRoles(derivedRoles);
      setStageRolePreset(derivedPresets);
    })();
  }, []);

  function applyPreset(p: Preset) {
    if (p.id === "custom") {
      setForm((f) => ({
        ...f,
        profileId: "custom",
        customProviderId: "",
        label: "",
        apiFormat: "openai",
        auth: "",
        baseUrl: "",
        model: "",
        maxContext: 128000,
        chatPath: "",
        modelsPath: "",
        extraHeaders: "",
        apiKey: "",
      }));
      setCaps(DEFAULT_CAPS);
      setFreeOnly(false);
      setTest({ kind: "idle" });
      setLiveModels([]);
      setLiveModelItems([]);
      setStageModels({});
      setStageRoles({});
      setStageRolePreset({});
      setStageCustom({});
      setToast(null);
      return;
    }
    setForm((f) => ({
      ...f,
      profileId: p.id,
      customProviderId: "",
      label: p.label,
      apiFormat: p.apiFormat ?? "openai",
      auth: p.auth ?? "",
      baseUrl: p.baseUrl,
      model: p.defaultModel,
      maxContext: p.maxContext,
      chatPath: "",
      modelsPath: "",
      extraHeaders: "",
      apiKey: "",
    }));
    setCaps(p.caps ?? defaultCapsFor(p.apiFormat ?? "openai"));
    setFreeOnly(p.id === "opencode");
    setTest({ kind: "idle" });
    setLiveModels([]);
    setLiveModelItems([]);
    setStageModels({});
    setStageRoles({});
    setStageRolePreset({});
    setStageCustom({});
    setToast(null);
  }

  function applyCustomProvider(p: CustomProvider) {
    setForm((f) => ({
      ...f,
      profileId: "custom",
      customProviderId: p.id,
      label: p.label,
      apiFormat: p.apiFormat,
      auth: p.auth ?? "",
      baseUrl: p.baseUrl,
      model: p.model,
      maxContext: p.maxContext,
      chatPath: p.chatPath ?? "",
      modelsPath: p.modelsPath ?? "",
      extraHeaders: headersToText(p.extraHeaders),
      apiKey: "",
    }));
    setCaps(p.caps ?? defaultCapsFor(p.apiFormat));
    setFreeOnly(false);
    setTest({ kind: "idle" });
    setLiveModels([]);
    setLiveModelItems([]);
    setStageModels({});
    setStageRoles({});
    setStageRolePreset({});
    setStageCustom({});
    setToast(null);
  }

  async function runTest() {
    const headers = parseHeadersText(form.extraHeaders);
    if (!headers.ok) {
      setTest({ kind: "fail", message: headers.error });
      return;
    }
    setTest({ kind: "running" });
    try {
      const res = await fetch("/api/config/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          profileId: form.profileId,
          customProviderId: form.customProviderId || undefined,
          label: form.label.trim() || undefined,
          apiFormat: form.apiFormat,
          auth: form.auth || undefined,
          baseUrl: form.baseUrl.trim(),
          apiKey: form.apiKey,
          model: form.model.trim(),
          maxContext: form.maxContext,
          caps,
          extraHeaders: headers.value,
          chatPath: form.chatPath.trim() || undefined,
          modelsPath: form.modelsPath.trim() || undefined,
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          ok: boolean;
          ms: number;
          reply?: string;
          error?: string;
          saved?: boolean;
          keySlots?: Record<string, string>;
        };
        error?: { message: string; hint?: string };
      };
      if (!json.ok || !json.data) {
        setTest({ kind: "fail", message: json.error?.message ?? "请求失败" });
        return;
      }
      if (json.data.saved) {
        if (json.data.keySlots) setKeySlots(json.data.keySlots);
        setForm((f) => ({ ...f, apiKey: "" }));
      }
      if (json.data.ok) {
        setTest({ kind: "ok", ms: json.data.ms, reply: json.data.reply });
        if (json.data.saved) setToast("已自动保存");
      } else {
        setTest({ kind: "fail", message: json.data.error ?? "连接失败" });
        if (json.data.saved) setToast("测试失败，但配置和 Key 已保存");
      }
    } catch (e) {
      setTest({ kind: "fail", message: (e as Error).message });
    }
  }

  async function save() {
    const headers = parseHeadersText(form.extraHeaders);
    if (!headers.ok) {
      setToast(headers.error);
      return;
    }
    setSaving(true);
    setToast(null);
    try {
      const res = await fetch("/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          profileId: form.profileId,
          customProviderId: form.customProviderId || undefined,
          label: form.label.trim() || undefined,
          apiFormat: form.apiFormat,
          auth: form.auth || undefined,
          baseUrl: form.baseUrl.trim(),
          apiKey: form.apiKey,
          model: form.model.trim(),
          writerModel: form.writerModel.trim(),
          stageModels: Object.fromEntries(Object.entries(stageModels).filter(([, v]) => v.trim())),
          stageRoles: Object.fromEntries(Object.entries(stageRoles).filter(([, v]) => v.trim())),
          maxContext: form.maxContext,
          caps,
          extraHeaders: headers.value,
          chatPath: form.chatPath.trim() || undefined,
          modelsPath: form.modelsPath.trim() || undefined,
          temperature: { text: form.tempText, json: form.tempJson },
        }),
      });
      const json = (await res.json()) as { ok: boolean; data?: ConfigView; error?: { message: string } };
      if (json.ok && json.data) {
        setView(json.data);
        setKeySlots(json.data.keySlots ?? {});
        setCustomProviders(json.data.customProviders ?? []);
        setForm((f) => ({
          ...f,
          apiKey: "",
          customProviderId: json.data?.customProviderId ?? "",
        }));
        setToast("已保存");
      } else {
        setToast(json.error?.message ?? "保存失败");
      }
    } finally {
      setSaving(false);
    }
  }

  function applyDefaultRoles() {
    const next: Record<string, string> = {};
    const nextPreset: Record<string, string> = {};
    for (const g of STAGE_MODEL_GROUPS) {
      const text = defaultRoleText(g.id);
      const preset = ROLE_PRESETS[g.id]?.[0];
      if (text) next[g.id] = text;
      if (preset) nextPreset[g.id] = preset.id;
    }
    setStageRoles(next);
    setStageRolePreset(nextPreset);
    setToast("已把全部阶段设为通用身份，记得点保存");
  }

  const activePreset = presets.find((p) => p.id === form.profileId);
  // 当前平台自己的 Key 掩码；切平台时不会串到别家
  const savedKeyMask = keySlots[keySlotOf(form.profileId, form.baseUrl)] ?? "";
  const hasStageModels = Object.values(stageModels).some((v) => v.trim());
  const hasStageConfig = hasStageModels || Object.values(stageRoles).some((v) => v.trim());

  // 现查到的模型优先于模板里写死的候选（聚合端点会下线、改名，写死的迟早过期）
  const modelOptions = liveModels.length
    ? liveModels.map((id) => {
        const meta = liveModelItems.find((m) => m.id === id);
        return { id, note: meta?.free ? "免费" : meta?.free === false ? "付费" : (meta?.name ?? "") };
      })
    : (activePreset?.modelSuggestions ?? []);
  // 分阶段下拉框的可选项：主线模型 + 当前供应商候选/现查结果
  const stageModelOptions = Array.from(
    new Set([form.model.trim(), ...modelOptions.map((m) => m.id)].filter(Boolean)),
  );

  function chooseModel(m: LiveModel) {
    setForm((f) => ({ ...f, model: m.id, ...(m.apiFormat ? { apiFormat: m.apiFormat } : {}) }));
    if (m.apiFormat) setCaps(defaultCapsFor(m.apiFormat));
  }

  async function fetchModels(onlyFree = freeOnly) {
    const headers = parseHeadersText(form.extraHeaders);
    if (!headers.ok) {
      setToast(headers.error);
      return;
    }
    setFetchingModels(true);
    setToast(null);
    try {
      const res = await fetch("/api/config/models", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseUrl: form.baseUrl.trim(),
          apiKey: form.apiKey,
          apiFormat: form.apiFormat,
          auth: form.auth || undefined,
          extraHeaders: headers.value,
          modelsPath: form.modelsPath.trim() || undefined,
          presetId: form.profileId,
          freeOnly: form.profileId === "opencode" ? onlyFree : undefined,
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          total: number;
          count: number;
          models: string[];
          items?: LiveModel[];
          freeCount?: number;
          paidCount?: number;
          unsupported: boolean;
        };
        error?: { message: string; hint?: string };
      };
      if (!json.ok || !json.data) {
        setToast(json.error?.hint ?? json.error?.message ?? "拉取失败");
        return;
      }
      if (json.data.unsupported) {
        setToast("该供应商不支持模型列表接口，请手动填模型名");
        return;
      }
      setLiveModels(json.data.models);
      setLiveModelItems(json.data.items ?? json.data.models.map((id) => ({ id })));
      if (json.data.freeCount != null) {
        setToast(
          `免费 ${json.data.freeCount} / 共 ${json.data.total} 个模型${onlyFree ? "，当前只显示免费" : "，已显示全部"}`,
        );
      } else {
        setToast(`拉到 ${json.data.total} 个模型，这里显示 ${json.data.count} 个`);
      }
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setFetchingModels(false);
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader
        kicker="设置"
        title="模型配置"
        desc="选内置模板，或选「自定义平台」接任意端点。所有请求直连你填的地址，不经任何中转。"
        actions={
          <>
            {view?.source === "db" && <span className="badge-muted">已保存在本地</span>}
            {view?.source === "env" && <span className="badge-muted">来自环境变量</span>}
          </>
        }
      />

      <Panel
        title="一键模板"
        desc="点选一个模板，下面的连接配置、模型与参数会按模板自动填好；已保存的自定义平台也在这一区。"
        actions={<span className="badge-muted">共 {presets.length + customProviders.length} 个平台</span>}
      >
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {presets.map((p) => {
            const isCustomCard = p.id === "custom";
            const active = isCustomCard
              ? form.profileId === "custom" && !form.customProviderId
              : p.id === form.profileId;
            const keySaved = Boolean(keySlots[p.id]);
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPreset(p)}
                aria-pressed={active}
                className={`flex cursor-pointer flex-col rounded-lg border p-3 text-left transition-colors duration-200 ${
                  active
                    ? "border-primary/50 bg-primary/10"
                    : "border-line bg-elevated hover:border-primary/50 hover:bg-elevated2"
                }`}
              >
                <span className="flex items-start justify-between gap-2">
                  <span className="min-w-0 truncate text-small font-medium text-ink">
                    {isCustomCard ? "＋ 新建自定义平台" : p.label}
                  </span>
                  {active && <span className="badge-primary shrink-0">使用中</span>}
                </span>
                <span className="mt-0.5 block truncate font-mono text-2xs text-muted">
                  {p.defaultModel || "按需填写模型"}
                </span>
                <span className="mt-1 flex items-center gap-1.5 text-2xs">
                  <span className={`dot ${keySaved ? "bg-ok" : "bg-faint"}`} />
                  <span className={keySaved ? "text-ok" : "text-faint"}>
                    {keySaved ? "Key 已保存" : "Key 未保存"}
                  </span>
                </span>
                {p.notes && (
                  <span className="mt-1 line-clamp-2 block text-2xs leading-snug text-faint">{p.notes}</span>
                )}
              </button>
            );
          })}
          {customProviders.length > 0 && (
            <div className="col-span-full mt-1 flex items-center gap-2">
              <span className="shrink-0 text-2xs uppercase tracking-[0.14em] text-faint">
                已保存的自定义平台
              </span>
              <span className="h-px flex-1 bg-line" />
            </div>
          )}
          {customProviders.map((p) => {
            const active = form.profileId === "custom" && form.customProviderId === p.id;
            const keySaved = Boolean(keySlots[keySlotOf("custom", p.baseUrl)]);
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => applyCustomProvider(p)}
                aria-pressed={active}
                className={`flex cursor-pointer flex-col rounded-lg border p-3 text-left transition-colors duration-200 ${
                  active
                    ? "border-primary/50 bg-primary/10"
                    : "border-line bg-elevated hover:border-primary/50 hover:bg-elevated2"
                }`}
              >
                <span className="flex items-start justify-between gap-2">
                  <span className="min-w-0 truncate text-small font-medium text-ink">
                    {p.label || p.model}
                  </span>
                  {active && <span className="badge-primary shrink-0">使用中</span>}
                </span>
                <span className="mt-0.5 block truncate font-mono text-2xs text-muted">{p.model}</span>
                <span className="mt-1 flex items-center gap-1.5 text-2xs">
                  <span className={`dot ${keySaved ? "bg-ok" : "bg-faint"}`} />
                  <span className={keySaved ? "text-ok" : "text-faint"}>
                    {keySaved ? "Key 已保存" : "Key 未保存"}
                  </span>
                </span>
                <span className="mt-1 line-clamp-2 block break-all text-2xs leading-snug text-faint">
                  {p.baseUrl}
                </span>
              </button>
            );
          })}
        </div>
      </Panel>

      <Panel title="连接配置" desc="端点与鉴权信息；切换模板会覆盖这里已填的内容。">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="label" htmlFor="baseUrl">
              Base URL
            </label>
            <input
              id="baseUrl"
              className="input w-full min-w-[300px] font-mono text-micro"
              value={form.baseUrl}
              onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
              placeholder="https://api.deepseek.com/v1"
              spellCheck={false}
            />
            <p className="mt-1 text-micro text-faint">
              多数供应商需要以 /v1 结尾；Gemini 填到 /v1beta，Anthropic 填到 /v1。
            </p>
          </div>

          <div className="sm:col-span-2">
            <label className="label" htmlFor="apiFormat">
              API 格式
            </label>
            <select
              id="apiFormat"
              className="input text-micro"
              value={form.apiFormat}
              onChange={(e) => {
                const next = e.target.value as ApiFormat;
                setForm((f) => ({
                  ...f,
                  apiFormat: next,
                  auth: f.profileId === "custom" ? "" : (activePreset?.auth ?? ""),
                }));
                setCaps(defaultCapsFor(next));
              }}
            >
              {API_FORMAT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <p className="mt-1 text-micro text-faint">
              {API_FORMAT_OPTIONS.find((o) => o.value === form.apiFormat)?.hint}
            </p>
          </div>

          <div className="sm:col-span-2">
            <label className="label" htmlFor="apiKey">
              API Key
            </label>
            <input
              id="apiKey"
              type="password"
              className="input w-full min-w-[300px] font-mono text-micro"
              value={form.apiKey}
              onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value }))}
              placeholder={savedKeyMask || activePreset?.keyHint || "sk-…"}
              autoComplete="off"
            />
            <p className="mt-1 text-micro text-faint">
              {savedKeyMask
                ? `已保存：${savedKeyMask}（留空表示不修改）`
                : (activePreset?.keyHint ?? "Ollama 本地可留空")}
            </p>
          </div>
        </div>

        {form.profileId === "custom" && (
          <div className="mt-5 rounded-lg border border-line bg-surface2 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-small font-semibold text-ink">
                {form.customProviderId ? "编辑自定义平台" : "新建自定义平台"}
              </h3>
              <span className="text-2xs text-faint">每个平台独立保存 Key</span>
            </div>
            <p className="mt-1 text-micro leading-relaxed text-faint">
              保存后会出现在上方「已保存的自定义平台」里，可保存多个并随时切换。
            </p>
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="label">
                  平台名称（可选）
                </label>
                <input
                  id="label"
                  className="input text-micro"
                  value={form.label}
                  onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder="例：Azure OpenAI / 公司内网网关"
                />
              </div>
              <div>
                <label className="label" htmlFor="auth">
                  认证方式
                </label>
                <select
                  id="auth"
                  className="input text-micro"
                  value={form.auth}
                  onChange={(e) => setForm((f) => ({ ...f, auth: e.target.value as "" | AuthType }))}
                >
                  {AUTH_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="chatPath">
                  聊天路径（可选）
                </label>
                <input
                  id="chatPath"
                  className="input w-full min-w-[300px] font-mono text-micro"
                  value={form.chatPath}
                  onChange={(e) => setForm((f) => ({ ...f, chatPath: e.target.value }))}
                  placeholder="chat/completions"
                  spellCheck={false}
                />
                <p className="mt-1 text-micro text-faint">
                  Azure 示例：deployments/部署名/chat/completions?api-version=2024-10-21
                </p>
              </div>
              <div>
                <label className="label" htmlFor="modelsPath">
                  模型列表路径（可选）
                </label>
                <input
                  id="modelsPath"
                  className="input w-full min-w-[300px] font-mono text-micro"
                  value={form.modelsPath}
                  onChange={(e) => setForm((f) => ({ ...f, modelsPath: e.target.value }))}
                  placeholder="models"
                  spellCheck={false}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="label" htmlFor="extraHeaders">
                  额外请求头（JSON，可选）
                </label>
                <textarea
                  id="extraHeaders"
                  className="input min-h-[72px] font-mono text-micro"
                  value={form.extraHeaders}
                  onChange={(e) => setForm((f) => ({ ...f, extraHeaders: e.target.value }))}
                  placeholder='{"HTTP-Referer":"https://example.com","X-Title":"Novel Generator"}'
                  spellCheck={false}
                />
              </div>
            </div>
            <div className="mt-4 flex flex-wrap gap-x-5 border-t border-line pt-2">
              <label className="flex min-h-[36px] cursor-pointer items-center gap-2 text-micro text-muted transition-colors duration-150 hover:text-ink2">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={caps.jsonObject}
                  onChange={(e) => setCaps((c) => ({ ...c, jsonObject: e.target.checked }))}
                />
                JSON 模式
              </label>
              <label className="flex min-h-[36px] cursor-pointer items-center gap-2 text-micro text-muted transition-colors duration-150 hover:text-ink2">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={caps.stream}
                  onChange={(e) => setCaps((c) => ({ ...c, stream: e.target.checked }))}
                />
                流式
              </label>
              <label className="flex min-h-[36px] cursor-pointer items-center gap-2 text-micro text-muted transition-colors duration-150 hover:text-ink2">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={caps.temperatureLocked}
                  onChange={(e) => setCaps((c) => ({ ...c, temperatureLocked: e.target.checked }))}
                />
                温度锁定
              </label>
            </div>
            <p className="mt-2 text-2xs leading-relaxed text-faint">
              常用 Base URL：OpenRouter https://openrouter.ai/api/v1 · 硅基流动 https://api.siliconflow.cn/v1 ·
              Azure 填到 /openai/deployments/部署名。本地网关可把认证设为「无鉴权」。
            </p>
          </div>
        )}
      </Panel>

      <Panel title="模型与生成参数" desc="主线模型用于所有阶段；正文模型可以单独指定更便宜的模型来降本。">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="label" htmlFor="model">
              主线模型（默认）
            </label>
            <input
              id="model"
              className="input w-full min-w-[300px] font-mono text-micro"
              value={form.model}
              onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
              list="model-suggestions"
              spellCheck={false}
            />
            {modelOptions.length > 0 && (
              <>
                <datalist id="model-suggestions">
                  {modelOptions.map((m) => (
                    <option key={m.id} value={m.id} />
                  ))}
                </datalist>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {modelOptions.slice(0, 8).map((m) => {
                    const meta = liveModelItems.find((x) => x.id === m.id);
                    const inferredFree =
                      form.profileId === "opencode" && liveModelItems.length === 0 ? true : undefined;
                    const free = meta?.free ?? inferredFree;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        title={m.note || meta?.name || m.id}
                        onClick={() => chooseModel(meta ?? { id: m.id })}
                        className={`cursor-pointer rounded border px-2 py-1 text-2xs transition-colors duration-150 ${
                          form.model === m.id
                            ? "border-primary text-primary"
                            : "border-line text-muted hover:border-primary/50 hover:text-ink"
                        }`}
                      >
                        <span>{meta?.name ?? m.id.split("/").pop()}</span>
                        {free === true && <span className="ml-1 text-ok">免费</span>}
                        {free === false && <span className="ml-1 text-warn/80">付费</span>}
                      </button>
                    );
                  })}
                </div>
                {form.profileId === "opencode" && (
                  <label className="mt-1 flex min-h-[36px] cursor-pointer items-center gap-2 text-micro text-muted transition-colors duration-150 hover:text-ink2">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={freeOnly}
                      onChange={(e) => {
                        const v = e.target.checked;
                        setFreeOnly(v);
                        void fetchModels(v);
                      }}
                    />
                    只显示免费模型（默认开启）
                  </label>
                )}
              </>
            )}
          </div>

          <div>
            <label className="label" htmlFor="writerModel">
              正文模型（可留空复用上面）
            </label>
            <input
              id="writerModel"
              className="input w-full min-w-[300px] font-mono text-micro"
              value={form.writerModel}
              onChange={(e) => setForm((f) => ({ ...f, writerModel: e.target.value }))}
              placeholder="更便宜的模型，降低写稿成本"
              spellCheck={false}
            />
          </div>

          <div>
            <label className="label" htmlFor="maxCtx">
              上下文窗口（tokens）
            </label>
            <input
              id="maxCtx"
              type="number"
              min={4096}
              step={1024}
              className="input w-full min-w-[300px] font-mono text-micro"
              value={form.maxContext}
              onChange={(e) => setForm((f) => ({ ...f, maxContext: Number(e.target.value) }))}
            />
            <p className="mt-1 text-2xs text-faint">
              按模型实际窗口填。同一个供应商不同模型差别很大，不确定就留模板默认。
            </p>
          </div>

          <div>
            <label className="label" htmlFor="tempText">
              正文温度 {form.tempText.toFixed(2)}
            </label>
            <input
              id="tempText"
              type="range"
              min={0.2}
              max={1.2}
              step={0.05}
              value={form.tempText}
              onChange={(e) => setForm((f) => ({ ...f, tempText: Number(e.target.value) }))}
              className="w-full accent-primary"
            />
          </div>

          <div>
            <label className="label" htmlFor="tempJson">
              结构化温度 {form.tempJson.toFixed(2)}
            </label>
            <input
              id="tempJson"
              type="range"
              min={0}
              max={0.8}
              step={0.05}
              value={form.tempJson}
              onChange={(e) => setForm((f) => ({ ...f, tempJson: Number(e.target.value) }))}
              className="w-full accent-primary"
            />
          </div>
        </div>
      </Panel>

      <Panel
        title="分阶段模型与身份"
        desc="模型留空 = 使用主线模型。所有阶段默认选中「通用」身份；需要差异化时再单独换模板或改职责。身份模板按「策划 / 结构 / 写作 / 编辑 / 审校」分类，频道与题材保持中立。"
        actions={
          <>
            <button
              className="btn-quiet btn-sm cursor-pointer"
              onClick={() => void fetchModels()}
              disabled={fetchingModels}
            >
              {fetchingModels ? "拉取中…" : liveModels.length ? "刷新模型列表" : "拉取可选模型"}
            </button>
            <button className="btn-secondary btn-sm cursor-pointer" onClick={applyDefaultRoles}>
              全部设为通用身份
            </button>
            {hasStageConfig && (
              <button
                className="btn-quiet btn-sm cursor-pointer"
                onClick={() => {
                  setStageModels({});
                  setStageRoles({});
                  setStageRolePreset({});
                  setStageCustom({});
                }}
              >
                清空分阶段
              </button>
            )}
          </>
        }
      >
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="table min-w-[680px]">
            <thead>
              <tr>
                <th className="w-[168px]">阶段</th>
                <th className="w-[330px]">模型</th>
                <th>身份模板</th>
              </tr>
            </thead>
            <tbody>
              {STAGE_MODEL_GROUPS.map((g) => {
                const value = stageModels[g.id] ?? "";
                const isCustom = stageCustom[g.id] || (value !== "" && !stageModelOptions.includes(value));
                return (
                  <tr key={g.id}>
                    <td>
                      <label className="block text-small font-medium text-ink" htmlFor={`stage-${g.id}`}>
                        {g.label}
                      </label>
                      <p className="mt-0.5 text-2xs leading-snug text-faint">{g.desc}</p>
                    </td>
                    <td>
                      <select
                        id={`stage-${g.id}`}
                        className="input w-full min-w-[300px] font-mono text-micro"
                        value={isCustom ? "__custom__" : value}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === "__custom__") {
                            setStageCustom((c) => ({ ...c, [g.id]: true }));
                            setStageModels((m) => ({ ...m, [g.id]: "" }));
                          } else {
                            setStageCustom((c) => ({ ...c, [g.id]: false }));
                            setStageModels((m) => ({ ...m, [g.id]: v }));
                          }
                        }}
                      >
                        <option value="">使用主线模型（{form.model || "未填"}）</option>
                        {stageModelOptions.map((id) => (
                          <option key={id} value={id}>
                            {id}
                          </option>
                        ))}
                        <option value="__custom__">手动输入模型名…</option>
                      </select>
                      {isCustom && (
                        <input
                          className="input mt-1 font-mono text-micro"
                          value={value}
                          onChange={(e) => setStageModels((m) => ({ ...m, [g.id]: e.target.value }))}
                          placeholder="输入模型 ID，例如 moonshotai/kimi-k3.1-pro"
                          spellCheck={false}
                        />
                      )}
                    </td>
                    <td>
                      <select
                        className="input text-micro"
                        aria-label={`${g.label} 身份模板`}
                        value={stageRolePreset[g.id] ?? ""}
                        onChange={(e) => {
                          const presetId = e.target.value;
                          const text = roleText(g.id, presetId);
                          if (text) {
                            setStageRoles((r) => ({ ...r, [g.id]: text }));
                            setStageRolePreset((r) => ({ ...r, [g.id]: presetId }));
                          }
                        }}
                      >
                        <option value="">选择身份模板（{g.label}）…</option>
                        {ROLE_CATEGORY_ORDER.map((cat) => {
                          const list = (ROLE_PRESETS[g.id] ?? []).filter((p) => p.category === cat);
                          if (list.length === 0) return null;
                          return (
                            <optgroup key={cat} label={cat}>
                              {list.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.label} · {p.summary}
                                </option>
                              ))}
                            </optgroup>
                          );
                        })}
                      </select>
                      <details className="group mt-1.5">
                        <summary className="flex min-h-[36px] cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 text-2xs text-faint transition-colors duration-150 hover:bg-elevated hover:text-ink2">
                          <span className="flex items-center gap-1.5">
                            <span
                              aria-hidden="true"
                              className="inline-block transition-transform duration-200 group-open:rotate-90"
                            >
                              ▸
                            </span>
                            身份提示词
                          </span>
                          <span className="tabular-nums">
                            {(stageRoles[g.id] ?? "").length} / 800 字
                          </span>
                        </summary>
                        <textarea
                          className="input mt-1.5 min-h-[88px] text-micro leading-relaxed"
                          value={stageRoles[g.id] ?? ""}
                          onChange={(e) => {
                            setStageRoles((r) => ({ ...r, [g.id]: e.target.value }));
                            setStageRolePreset((r) => ({ ...r, [g.id]: "" }));
                          }}
                          placeholder="身份/职责（留空则用该阶段默认提示词）"
                          maxLength={800}
                          rows={4}
                          spellCheck={false}
                        />
                      </details>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>

      {activePreset && (
        <Panel title="当前接入能力">
          <div className="flex flex-wrap gap-1.5">
            <Chip on={caps.jsonObject} label="JSON 模式" />
            <Chip on={caps.jsonSchema} label="JSON Schema" />
            <Chip on={caps.stream} label="流式" />
            <Chip on={caps.prefixCache} label="前缀缓存" />
            <Chip on={!caps.temperatureLocked} label="可调温度" />
          </div>
          <p className="mt-3 text-micro leading-relaxed text-faint">
            协议：{API_FORMAT_OPTIONS.find((o) => o.value === form.apiFormat)?.label ?? form.apiFormat}
            {" · 认证："}
            {AUTH_OPTIONS.find((o) => o.value === form.auth)?.label ?? "自动"}
          </p>
          <p className="mt-1 text-micro leading-relaxed text-faint">
            缺 JSON 模式时会自动降级为「prompt 强约束 + 修复器」，不会中断流程，但结构化成功率会低一些。
          </p>
        </Panel>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <VerifyModelCard />
        <BackupCard />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button className="btn-secondary cursor-pointer" onClick={runTest} disabled={test.kind === "running"}>
          {test.kind === "running" ? "测试中…" : "测试连接"}
        </button>
        <button className="btn-primary cursor-pointer" onClick={save} disabled={saving}>
          {saving ? "保存中…" : "保存"}
        </button>
        <button className="btn-quiet cursor-pointer" onClick={() => void fetchModels()} disabled={fetchingModels}>
          {fetchingModels ? "拉取中…" : liveModels.length ? "刷新模型列表" : "拉取可用模型"}
        </button>
        {toast && <span className="text-micro text-muted">{toast}</span>}
      </div>

      {test.kind === "ok" && (
        <div className="rounded-lg border border-ok/30 bg-ok/10 px-3.5 py-2.5 text-small text-ok">
          连接成功 · {test.ms}ms · 回复「{test.reply}」
        </div>
      )}
      {test.kind === "fail" && (
        <div className="rounded-lg border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-small text-danger">
          {test.message}
        </div>
      )}

      <div className="border-t border-line pt-4">
        <Link href="/projects/new" className="btn-secondary cursor-pointer">
          去立项 →
        </Link>
      </div>
    </div>
  );
}

function VerifyModelCard() {
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/config/verify", { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: { model: string } };
        if (json.ok && json.data) setModel(json.data.model ?? "");
      } catch {
        /* 读取失败按未配置处理 */
      }
    })();
  }, []);

  async function save() {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const res = await fetch("/api/config/verify", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: model.trim() }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { model: string }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "保存失败");
      setModel(json.data?.model ?? "");
      setMsg(json.data?.model ? `已启用复核模型：${json.data.model}` : "已关闭复核模型（用同一模型复核）");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title="复核模型（可选）"
      desc="独立验证层：自动修复后用另一个模型判断矛盾是否真的解决，避免「同一个模型自己改、自己说好了」。留空则沿用主线模型。模型名必须与当前平台可用；这里只改模型名，不换平台。"
    >
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input max-w-xs font-mono text-micro"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder="例如 deepseek-reasoner / kimi-k2"
          spellCheck={false}
        />
        <button className="btn-primary btn-sm cursor-pointer" onClick={() => void save()} disabled={busy}>
          {busy ? "保存中…" : "保存"}
        </button>
        {msg && <span className="text-micro text-ok">{msg}</span>}
        {err && <span className="text-micro text-danger">{err}</span>}
      </div>
    </Panel>
  );
}

function BackupCard() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const res = await fetch("/api/admin/backup", { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: { path: string }; error?: { message: string } };
      if (!json.ok || !json.data?.path) throw new Error(json.error?.message ?? "备份失败");
      setMsg(json.data.path);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title="数据备份"
      desc="写库前建议先备份：整库复制到 data/ 下，自动只保留最近 10 份。大批量修复、重建状态卡之前先点一次。"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn-ghost cursor-pointer" onClick={() => void run()} disabled={busy}>
          {busy ? "备份中…" : "立即备份"}
        </button>
        {msg && <span className="break-all text-micro text-ok">已备份：{msg}</span>}
        {err && <span className="text-micro text-danger">{err}</span>}
      </div>
    </Panel>
  );
}

function Chip({ on, label }: { on: boolean; label: string }) {
  return (
    <span
      className={`chip ${on ? "border-ok/40 text-ok" : "opacity-45"}`}
      title={on ? "支持" : "不支持"}
    >
      {on ? "✓" : "×"} {label}
    </span>
  );
}
