"use client";

import { useCallback, useEffect, useState } from "react";

import { PageHeader, Panel } from "@/components/ui/primitives";

interface ImageView {
  provider: "pollinations" | "cloudflare";
  pollinations: { tokenMasked: string; hasToken: boolean; model: string; baseUrl: string };
  cloudflare: { accountId: string; apiTokenMasked: string; hasToken: boolean; model: string };
  ready: boolean;
  source: "db" | "env";
}

interface TestResult {
  dataUrl: string;
  bytes: number;
  ms: number;
  provider: string;
  model: string;
}

const CF_MODELS = [
  { id: "@cf/black-forest-labs/flux-1-schnell", label: "FLUX.1 schnell（推荐，1024×1024）" },
];

export default function ImageSettingsPage() {
  const [view, setView] = useState<ImageView | null>(null);
  const [provider, setProvider] = useState<"pollinations" | "cloudflare">("pollinations");
  const [pollToken, setPollToken] = useState("");
  const [pollModel, setPollModel] = useState("flux");
  const [pollBaseUrl, setPollBaseUrl] = useState("https://image.pollinations.ai");
  const [cfAccountId, setCfAccountId] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [cfModel, setCfModel] = useState(CF_MODELS[0].id);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/config/image", { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: ImageView; error?: { message: string } };
    if (!json.ok || !json.data) {
      setToast({ kind: "err", text: json.error?.message ?? "加载失败" });
      return;
    }
    const d = json.data;
    setView(d);
    setProvider(d.provider);
    setPollModel(d.pollinations.model);
    setPollBaseUrl(d.pollinations.baseUrl);
    setCfAccountId(d.cloudflare.accountId);
    setCfModel(d.cloudflare.model);
    setPollToken("");
    setCfToken("");
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function payload() {
    return {
      provider,
      pollinations: { token: pollToken, model: pollModel, baseUrl: pollBaseUrl },
      cloudflare: { accountId: cfAccountId, apiToken: cfToken, model: cfModel },
    };
  }

  async function save() {
    setBusy(true);
    setToast(null);
    try {
      const res = await fetch("/api/config/image", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload()),
      });
      const json = (await res.json()) as { ok: boolean; data?: ImageView; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "保存失败");
      setView(json.data);
      setPollToken("");
      setCfToken("");
      setToast({ kind: "ok", text: "已保存。之后生成封面会使用这套配置。" });
    } catch (e) {
      setToast({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function runTest() {
    setTesting(true);
    setToast(null);
    setTest(null);
    try {
      const res = await fetch("/api/config/image/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload()),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: TestResult;
        error?: { message: string; hint?: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.hint ?? json.error?.message ?? "测试失败");
      setTest(json.data);
      setToast({ kind: "ok", text: `测试成功：${json.data.provider} · ${json.data.ms}ms` });
    } catch (e) {
      setToast({ kind: "err", text: (e as Error).message });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="page py-10">
      <PageHeader
        kicker="设置"
        title="生图 API"
        desc="封面提示词由小说信息自动生成，这里只选「用哪家生图」。两家都有免费额度，默认 Pollinations 无需任何 Key。"
        actions={
          <>
            {view?.source === "db" && <span className="badge-muted">已保存在本地</span>}
            {view?.source === "env" && <span className="badge-muted">来自环境变量</span>}
          </>
        }
      />

      {toast && (
        <div
          className={`mb-5 rounded-lg border px-4 py-3 text-small ${
            toast.kind === "ok"
              ? "border-ok/30 bg-ok/10 text-ok"
              : "border-danger/30 bg-danger/10 text-danger"
          }`}
        >
          {toast.text}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <button
          onClick={() => setProvider("pollinations")}
          className={`cursor-pointer rounded-xl border p-5 text-left transition-colors ${
            provider === "pollinations"
              ? "border-primary/60 bg-primary/10"
              : "border-line bg-surface hover:border-lineStrong"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-h3 font-medium text-ink">Pollinations</span>
            <span className="badge-ok">免费 · 无需 Key</span>
          </div>
          <p className="mt-2 text-small leading-relaxed text-muted">
            开箱即用，直接根据提示词出图。匿名约 45 秒 1 张，右下角带小水印；配置免费账号 Token 可提升额度。
          </p>
          <div className="mt-3 text-micro text-faint">
            {view?.provider === "pollinations" ? "✓ 当前使用中" : "点击切换"}
          </div>
        </button>

        <button
          onClick={() => setProvider("cloudflare")}
          className={`cursor-pointer rounded-xl border p-5 text-left transition-colors ${
            provider === "cloudflare"
              ? "border-primary/60 bg-primary/10"
              : "border-line bg-surface hover:border-lineStrong"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-h3 font-medium text-ink">Cloudflare Workers AI</span>
            <span className="badge-primary">免费日额度 · 无水印</span>
          </div>
          <p className="mt-2 text-small leading-relaxed text-muted">
            用 FLUX.1 schnell 出图，免费 Neurons 额度每天重置，个人做封面一般够用；需要 Account ID 和 API Token。
          </p>
          <div className="mt-3 text-micro text-faint">
            {view?.provider === "cloudflare" ? "✓ 当前使用中" : "点击切换"}
          </div>
        </button>
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <Panel
          title={provider === "pollinations" ? "Pollinations 设置" : "Cloudflare Workers AI 设置"}
          desc={
            provider === "pollinations"
              ? "全部可留空。留空 Token 时继续使用匿名免费额度；模型默认 flux。"
              : undefined
          }
          actions={
            <>
              <button className="btn-primary btn-sm" onClick={save} disabled={busy || testing}>
                {busy ? "保存中…" : "保存配置"}
              </button>
              <button className="btn-secondary btn-sm" onClick={runTest} disabled={busy || testing}>
                {testing ? "测试中…" : "测试生图"}
              </button>
            </>
          }
        >
          {provider === "pollinations" ? (
            <>
              <div className="grid gap-4">
                <div>
                  <label className="label" htmlFor="poll-token">
                    Token（可选）
                  </label>
                  <input
                    id="poll-token"
                    type="password"
                    className="input"
                    value={pollToken}
                    onChange={(e) => setPollToken(e.target.value)}
                    placeholder={
                      view?.pollinations.hasToken
                        ? `${view.pollinations.tokenMasked}（已保存，留空表示不修改）`
                        : "留空 = 匿名免费；注册 Token 可提升额度"
                    }
                  />
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="label" htmlFor="poll-model">
                      模型
                    </label>
                    <select
                      id="poll-model"
                      className="input"
                      value={pollModel}
                      onChange={(e) => setPollModel(e.target.value)}
                    >
                      <option value="flux">flux（质量更好）</option>
                      <option value="turbo">turbo（速度更快）</option>
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="poll-base">
                      Base URL（进阶）
                    </label>
                    <input
                      id="poll-base"
                      className="input"
                      value={pollBaseUrl}
                      onChange={(e) => setPollBaseUrl(e.target.value)}
                      placeholder="https://image.pollinations.ai"
                    />
                  </div>
                </div>
              </div>
              <p className="mt-4 text-micro text-faint">匿名免费额度约 45 秒 1 张。</p>
            </>
          ) : (
            <>
              <p className="mb-4 text-small leading-relaxed text-muted">
                到 Cloudflare 控制台创建具备 <span className="text-ink">Workers AI</span> 权限的 API Token，并复制
                Account ID。密钥只存在本机数据库，不会经过第三方中转。
              </p>
              <div className="grid gap-4">
                <div>
                  <label className="label" htmlFor="cf-account">
                    Account ID
                  </label>
                  <input
                    id="cf-account"
                    className="input"
                    value={cfAccountId}
                    onChange={(e) => setCfAccountId(e.target.value)}
                    placeholder="在 Cloudflare 控制台右侧或 Workers AI 页面复制"
                  />
                </div>
                <div>
                  <label className="label" htmlFor="cf-token">
                    API Token
                  </label>
                  <input
                    id="cf-token"
                    type="password"
                    className="input"
                    value={cfToken}
                    onChange={(e) => setCfToken(e.target.value)}
                    placeholder={
                      view?.cloudflare.hasToken
                        ? `${view.cloudflare.apiTokenMasked}（已保存，留空表示不修改）`
                        : "粘贴 Workers AI 权限的 API Token"
                    }
                  />
                </div>
                <div>
                  <label className="label" htmlFor="cf-model">
                    模型
                  </label>
                  <select
                    id="cf-model"
                    className="input"
                    value={cfModel}
                    onChange={(e) => setCfModel(e.target.value)}
                  >
                    {CF_MODELS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1.5 text-micro leading-relaxed text-faint">
                    FLUX schnell 输出 1024×1024，封面展示时会自动裁成竖版。免费额度按 Neurons 每日重置。
                  </p>
                </div>
              </div>

              <div className="mt-4 rounded-lg border border-warn/30 bg-warn/10 px-3.5 py-3 text-micro leading-relaxed text-warn">
                注意：不要选 R2 / S3 模板，也不要使用 S3 访问密钥。必须创建带
                <span className="mx-1 text-ink">Workers AI</span>
                权限的 API Token，否则调用会返回 401/403。
              </div>
              <div className="mt-2 rounded-lg border border-line bg-surface2 px-3.5 py-3 text-micro leading-relaxed text-muted">
                获取方式：Cloudflare Dashboard → My Profile → API Tokens → Create Token → Custom token → Account 权限选{" "}
                <span className="text-ink">Workers AI（Read 或 Edit）</span>；Account ID 在 Workers &amp; Pages 或 Workers AI
                页面右侧可以找到。
              </div>
            </>
          )}
        </Panel>

        <aside className="space-y-5">
          <Panel title="测试结果" desc={!test ? "点「测试生图」会生成一张小图，不会覆盖作品封面。" : undefined}>
            {test && (
              <div>
                <img
                  src={test.dataUrl}
                  alt="生图测试结果"
                  className="max-h-72 w-full rounded-lg border border-line object-contain"
                />
                <div className="mt-3 space-y-1 text-micro text-muted">
                  <div>
                    供应商：<span className="text-ink2">{test.provider}</span>
                  </div>
                  <div>
                    模型：<span className="text-ink2">{test.model}</span>
                  </div>
                  <div className="tabular-nums">
                    {Math.round(test.bytes / 1024)} KB · {test.ms} ms
                  </div>
                </div>
              </div>
            )}
          </Panel>

          <Panel title="封面会怎么用">
            <ol className="space-y-2 text-small leading-relaxed text-muted">
              <li>1. 读取书名、题材、故事、主角和世界设定。</li>
              <li>2. 由文本模型自动写英文封面提示词。</li>
              <li>3. 用这里选定的生图 API 出图，存到本地。</li>
              <li>4. 首页和工作台自动显示，可随时换一张。</li>
            </ol>
          </Panel>
        </aside>
      </div>
    </div>
  );
}
