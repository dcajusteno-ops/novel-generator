"use client";

import Link from "next/link";

import { PageHeader } from "@/components/ui/primitives";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCategoryDefinition } from "@/core/recipes/categories";

interface GoldenFingerOption {
  type: string;
  name: string;
  oneLiner: string;
  cost: string;
}
interface RecipePayload {
  id: string;
  label: string;
  why: string;
  definition?: string;
  loglines: string[];
  protagonistSeeds?: {
    archetype: string;
    want: string;
    flaw: string;
    bottomLine: string;
  }[];
  goldenFingers: GoldenFingerOption[];
  hooks: string[];
  payoffs?: string[];
  taboos: string[];
  tropes: string[];
  firstScene: string;
}
interface RecipeItem {
  id: string;
  channel: string;
  genre: string;
  subGenre: string;
  label: string;
  why: string;
  payload: RecipePayload;
}

interface Brief {
  step: number;
  status: string;
  channel: string;
  genre: string;
  subGenre: string;
  tone: string;
  scale: "serial" | "short";
  targetChapters: number;
  chapterWords: number;
  commercialIntensity: string;
  protagonistSeed: { name?: string; archetype?: string; flaw?: string; bottomLine?: string; want?: string };
  gfPreference: { type?: string; name?: string; style?: string };
  hookPreference: string[];
  mustHave: string[];
  avoid: string[];
  freeText: string;
  revision: number;
}

interface TrendItem {
  channel: "男频" | "女频";
  genre: string;
  subGenre: string;
  why: string;
  tropes: string[];
  hook: string;
}

const STEPS = [
  { n: 1, title: "方向", desc: "写给谁看、写什么" },
  { n: 2, title: "体量", desc: "多少章、每章多长" },
  { n: 3, title: "主角", desc: "他是谁、他缺什么" },
  { n: 4, title: "金手指", desc: "他凭什么翻盘" },
  { n: 5, title: "爽点", desc: "读者要看什么" },
  { n: 6, title: "确认", desc: "最后再说两句" },
];

const ARCHETYPES = [
  "废柴逆袭",
  "身负血仇",
  "扮猪吃虎",
  "冷静理智",
  "热血愣头青",
  "重生者",
  "穿越者",
  "市井老油条",
  "被逐者/流放者",
  "替身/假身份",
  "反派洗白",
  "规则守序者",
  "手艺人/技术流",
  "普通人/社畜",
  "失忆者",
  "伪装者",
  "团队军师",
  "边缘小人物",
];

const GF_TYPES: { type: string; label: string; hint: string }[] = [
  { type: "system", label: "系统", hint: "有面板/任务/兑换，规则最清晰" },
  { type: "relic", label: "随身物品", hint: "一件有来历的东西" },
  { type: "bloodline", label: "血脉 / 体质", hint: "长在自己身上，代价也长在身上" },
  { type: "knowledge", label: "知识 / 信息差", hint: "知道别人不知道的事" },
  { type: "rebirth", label: "重生 / 预知", hint: "记得未来" },
  { type: "none", label: "没有金手指", hint: "靠手艺和人心，最难写但最耐看" },
];

const HOOKS = ["打脸", "扮猪吃虎", "逆袭", "装逼成功", "护短", "复仇", "升级快感", "日常温馨", "智斗", "多人博弈"];

const INTENSITY = [
  { v: "strong", label: "强 · 番茄/七猫", desc: "每 2 章一次爽点，章末必须断章，单章 2000–2500 字" },
  { v: "standard", label: "标准 · 起点/晋江", desc: "每 3 章一次爽点，允许铺陈，单章 2500–3500 字" },
  { v: "soft", label: "弱 · 出版向", desc: "不套固定节奏，允许铺垫章，只要求软钩子" },
];

const TONE_LABEL: Record<string, string> = {
  terse: "简洁利落",
  suspense: "悬疑紧张",
  hot: "热血激昂",
  lush: "华丽铺陈",
};

function WizardInner() {
  const router = useRouter();
  const params = useSearchParams();
  const resumeId = params.get("id");

  const [projectId, setProjectId] = useState<string | null>(resumeId);
  const [recipes, setRecipes] = useState<RecipeItem[]>([]);
  const [step, setStep] = useState(1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [missing, setMissing] = useState<string[]>([]);

  // 逗号分隔的列表不能直接绑数组：每次按键都 split 回去会把末尾逗号吞掉，
  // 中文输入法下还会打断组合。用本地字符串托管，失焦时才解析。
  const [mustRaw, setMustRaw] = useState("");
  const [avoidRaw, setAvoidRaw] = useState("");
  const [customHook, setCustomHook] = useState("");
  const [trends, setTrends] = useState<TrendItem[]>([]);
  const [trendChannel, setTrendChannel] = useState("");
  const [trendNote, setTrendNote] = useState<string | null>(null);
  const [trendLoading, setTrendLoading] = useState(false);
  const trendReq = useRef(0);
  const [aiOpenings, setAiOpenings] = useState<{ text: string; why?: string }[]>([]);
  const [aiSeeds, setAiSeeds] = useState<
    { name: string; archetype: string; want: string; flaw: string; bottomLine: string }[]
  >([]);
  const [aiBusy, setAiBusy] = useState<"opening" | "protagonist" | "">("");
  const [aiNote, setAiNote] = useState<string | null>(null);
  const [fanqieCats, setFanqieCats] = useState<{ id: string; name: string; channel: string }[]>([]);
  const parseList = (s: string) =>
    s
      .split(/[，,、]/)
      .map((x) => x.trim())
      .filter(Boolean);

  const [title, setTitle] = useState("");
  // 参考样书：绑了之后，全书大纲/章纲/正文都会带上「学这本的写法」的画像段
  const [styleSamples, setStyleSamples] = useState<{ id: string; title: string; chapterCount: number }[]>([]);
  const [styleSampleId, setStyleSampleId] = useState("");
  const [brief, setBrief] = useState<Brief>({
    step: 1,
    status: "draft",
    channel: "男频",
    genre: "",
    subGenre: "",
    tone: "terse",
    scale: "serial",
    targetChapters: 60,
    chapterWords: 2300,
    commercialIntensity: "strong",
    protagonistSeed: {},
    gfPreference: {},
    hookPreference: [],
    mustHave: [],
    avoid: [],
    freeText: "",
    revision: 0,
  });

  useEffect(() => {
    void (async () => {
      const res = await fetch("/api/recipes", { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: { items: RecipeItem[] } };
      if (json.ok && json.data) setRecipes(json.data.items);

      // 番茄小说实时分类（失败不影响其它流程）
      try {
        const c = await fetch("/api/trends/categories", { cache: "no-store" });
        const cj = (await c.json()) as { ok: boolean; data?: { items: { id: string; name: string; channel: string }[] } };
        if (cj.ok && cj.data) setFanqieCats(cj.data.items);
      } catch {
        /* 站点不可用时静默降级 */
      }
    })();
  }, []);

  // 项目一旦创建就把 id 写回 URL：刷新 / 关页后还能从 ?id= 继续，而不是从零再来
  useEffect(() => {
    if (projectId && !resumeId) {
      router.replace(`/projects/new?id=${projectId}`);
    }
  }, [projectId, resumeId, router]);

  useEffect(() => {
    if (!resumeId) return;
    void (async () => {
      const res = await fetch(`/api/projects/${resumeId}/brief`, { cache: "no-store" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { brief: Brief; missing: string[]; project: { title: string } };
      };
      if (json.ok && json.data) {
        setBrief(json.data.brief);
        setStep(Math.min(6, json.data.brief.step || 1));
        setTitle(json.data.project.title);
        setMissing(json.data.missing);
        setMustRaw(json.data.brief.mustHave.join("，"));
        setAvoidRaw(json.data.brief.avoid.join("，"));
      }
    })();
  }, [resumeId]);

  const recipe = useMemo(
    () => recipes.find((r) => r.genre === brief.genre && r.subGenre === brief.subGenre),
    [recipes, brief.genre, brief.subGenre],
  );
  const categoryDef = useMemo(
    () => getCategoryDefinition(brief.genre, brief.channel),
    [brief.genre, brief.channel],
  );
  const hookOptions = useMemo(() => {
    const set = new Set<string>([
      ...(recipe?.payload.payoffs?.length ? recipe.payload.payoffs : (recipe?.payload.hooks ?? [])),
      ...(categoryDef?.payoffs ?? []),
      ...HOOKS,
      ...brief.hookPreference,
    ]);
    return Array.from(set);
  }, [recipe, categoryDef, brief.hookPreference]);
  const openingOptions = useMemo(() => {
    if (recipe) {
      return Array.from(new Set([...(recipe.payload.loglines ?? []), ...(recipe.payload.hooks ?? [])]));
    }
    return categoryDef?.openings ?? [];
  }, [recipe, categoryDef]);
  // 切换频道后，旧频道的风向不能继续显示在新频道下面
  const visibleTrends = trendChannel === brief.channel ? trends : [];
  const visibleTrendNote = trendChannel === brief.channel ? trendNote : null;

  useEffect(() => {
    let alive = true;
    fetch("/api/samples")
      .then((r) => r.json())
      .then((json: { ok: boolean; data?: { samples: { id: string; title: string; chapterCount: number }[] } }) => {
        if (alive && json.ok && json.data) setStyleSamples(json.data.samples);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const ensureProject = useCallback(async (): Promise<string> => {
    if (projectId) return projectId;
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: title.trim() || undefined,
        channel: brief.channel,
        genre: brief.genre,
        styleSampleId: styleSampleId || undefined,
      }),
    });
    const json = (await res.json()) as { ok: boolean; data?: { id: string }; error?: { message: string } };
    if (!json.ok || !json.data) throw new Error(json.error?.message ?? "创建项目失败");
    setProjectId(json.data.id);
    return json.data.id;
  }, [projectId, title, brief.channel, brief.genre, styleSampleId]);

  async function fetchTrends(force = false) {
    const req = ++trendReq.current;
    const target = brief.channel;
    setTrendLoading(true);
    setTrendNote(null);
    try {
      const res = await fetch("/api/trends", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: target,
          force,
          exclude: force ? visibleTrends.map((t) => `${t.genre}·${t.subGenre}`) : [],
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { items: TrendItem[]; note?: string; sourceNote?: string; hits?: number; fetchedAt: number };
        error?: { message: string; hint?: string };
      };
      if (req !== trendReq.current) return;
      if (!json.ok || !json.data) throw new Error(json.error?.hint ?? json.error?.message ?? "获取失败");
      setTrends(json.data.items);
      setTrendChannel(target);
      const bits = [json.data.note, json.data.sourceNote].filter(Boolean);
      setTrendNote(bits.join(" · "));
    } catch (e) {
      if (req !== trendReq.current) return;
      setTrendChannel(target);
      setTrendNote((e as Error).message);
    } finally {
      if (req === trendReq.current) setTrendLoading(false);
    }
  }

  async function fetchAi(mode: "opening" | "protagonist") {
    setAiBusy(mode);
    setAiNote(null);
    try {
      const res = await fetch("/api/inspiration", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode,
          channel: brief.channel,
          genre: brief.genre,
          subGenre: brief.subGenre,
          freeText: brief.freeText,
          exclude:
            mode === "opening"
              ? [...aiOpenings.map((o) => o.text), ...openingOptions].slice(0, 20)
              : aiSeeds.map((s) => s.name),
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { openings?: { text: string; why?: string }[]; seeds?: typeof aiSeeds; note?: string };
        error?: { message: string; hint?: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.hint ?? json.error?.message ?? "获取失败");
      if (mode === "opening") setAiOpenings(json.data.openings ?? []);
      else setAiSeeds(json.data.seeds ?? []);
      setAiNote(json.data.note ?? null);
    } catch (e) {
      setAiNote((e as Error).message);
    } finally {
      setAiBusy("");
    }
  }

  function commitList(field: "mustHave" | "avoid", raw: string) {
    setBrief((b) => ({ ...b, [field]: parseList(raw) }));
  }

  function addCustomHook() {
    const v = customHook.trim();
    if (!v) return;
    setBrief((b) => ({ ...b, hookPreference: Array.from(new Set([...b.hookPreference, v])) }));
    setCustomHook("");
  }

  async function persist(nextStep: number): Promise<string[]> {
    const id = await ensureProject();
    // 用输入框里的原始文本为准，避免"打完字直接点下一步"丢内容
    const payload = {
      ...brief,
      title: title.trim() || undefined,
      mustHave: parseList(mustRaw),
      avoid: parseList(avoidRaw),
      step: nextStep,
    };
    const res = await fetch(`/api/projects/${id}/brief`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = (await res.json()) as { ok: boolean; data?: { missing: string[] }; error?: { message: string } };
    if (!json.ok) throw new Error(json.error?.message ?? "保存失败");
    const miss = json.data?.missing ?? [];
    setMissing(miss);
    setBrief((b) => ({ ...b, mustHave: payload.mustHave, avoid: payload.avoid }));
    return miss;
  }

  async function goNext() {
    setErr(null);
    setBusy(true);
    try {
      const next = Math.min(6, step + 1);
      await persist(next);
      setStep(next);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function finish() {
    setErr(null);
    setBusy(true);
    try {
      const id = await ensureProject();
      const miss = await persist(6);
      if (miss.length > 0) throw new Error(`还缺：${miss.join("、")}`);
      const res = await fetch(`/api/projects/${id}/brief/confirm`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "确认失败");
      router.push(`/projects/${id}/overview`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const canNext = (() => {
    if (step === 1) return Boolean(brief.channel && brief.genre);
    if (step === 2) return brief.targetChapters > 0;
    if (step === 3) return Boolean(brief.protagonistSeed.archetype);
    if (step === 4) return Boolean(brief.gfPreference.type);
    if (step === 5) return brief.hookPreference.length > 0;
    return true;
  })();

  return (
    <div className="page py-10">
      <PageHeader
        kicker="新建作品"
        title="立一个新项目"
        desc="每一步都可以点推荐项，也可以自己写。第 1 步点「下一步」会创建并保存项目，之后关掉页面不会丢。"
        back={{ href: "/", label: "返回书架" }}
        actions={projectId ? <span className="badge-ok">已保存</span> : undefined}
      />

      <div className="grid gap-5 lg:grid-cols-[208px_minmax(0,1fr)]">
        {/* 步骤条 */}
        <aside className="space-y-0.5 lg:sticky lg:top-[92px] lg:self-start">
          {STEPS.map((s) => {
            const done = s.n < step;
            const active = s.n === step;
            return (
              <button
                key={s.n}
                onClick={() => s.n <= step && setStep(s.n)}
                disabled={s.n > step}
                className={`w-full rounded-lg px-3 py-2.5 text-left transition-colors ${
                  active ? "bg-primary/10 text-ink" : done ? "text-muted hover:bg-elevated" : "text-faint"
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-micro ${
                      active
                        ? "bg-primary text-[#1a1220]"
                        : done
                          ? "border border-ok/60 text-ok"
                          : "border border-line text-faint"
                    }`}
                  >
                    {done ? "✓" : s.n}
                  </span>
                  <span className="text-body">{s.title}</span>
                </div>
                <div className="ml-7 mt-0.5 text-micro text-faint">{s.desc}</div>
              </button>
            );
          })}
          {(brief.channel || brief.genre) && (
            <div className="mt-3 rounded-lg border border-line bg-elevated px-3 py-2">
              <div className="text-micro text-muted">已选</div>
              <div className="mt-0.5 text-micro text-ink">
                {[brief.channel, brief.genre, brief.subGenre].filter(Boolean).join(" · ") || "—"}
              </div>
              <div className="text-micro text-faint">
                {brief.targetChapters} 章 × {brief.chapterWords} 字
              </div>
            </div>
          )}
        </aside>

        {/* 内容 */}
        <section className="panel p-6">
          {step === 1 && (
            <div>
              <h2 className="font-ui text-h2 font-semibold">这本书写给谁看？</h2>
              <p className="mt-1 text-micro text-muted">频道决定读者预期，题材决定默认套路。</p>

              <div className="mt-5">
                <label className="label" htmlFor="title">
                  作品名（可留空，之后用 AI 书名）
                </label>
                <input
                  id="title"
                  className="input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例：被逐宗门我记下生死簿"
                />
              </div>

              <div className="mt-5">
                <label className="label" htmlFor="style-sample">
                  参考样书（可选 · 学它的切入角度与标题写法，不会复刻剧情）
                </label>
                <select
                  id="style-sample"
                  className="input"
                  value={styleSampleId}
                  onChange={(e) => setStyleSampleId(e.target.value)}
                >
                  <option value="">不参考</option>
                  {styleSamples.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}（{s.chapterCount} 章）
                    </option>
                  ))}
                </select>
                {styleSamples.length === 0 && (
                  <div className="mt-1 text-micro text-faint">
                    还没有样书：到顶栏「样板库」导入一本读者认可的同类书，再回来选。
                  </div>
                )}
              </div>

              <div className="mt-5 flex gap-2">
                {["男频", "女频"].map((c) => (
                  <button
                    key={c}
                    onClick={() =>
                      setBrief((b) => ({ ...b, channel: c, genre: "", subGenre: "" }))
                    }
                    className={`rounded-lg border px-4 py-2 text-body ${
                      brief.channel === c
                        ? "border-primary bg-primary/10 text-ink"
                        : "border-line bg-elevated text-muted hover:border-primary/50"
                    }`}
                  >
                    {c}
                  </button>
                ))}
              </div>

              {fanqieCats.filter((c) => c.channel === brief.channel).length > 0 && (
                <div className="mt-5">
                  <div className="flex items-baseline justify-between">
                    <span className="label">番茄小说实时分类</span>
                    <span className="text-micro text-faint">直接来自排行榜 · 6 小时缓存</span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {fanqieCats
                      .filter((c) => c.channel === brief.channel)
                      .map((c) => {
                        const on = brief.genre === c.name;
                        return (
                          <button
                            key={c.id}
                            onClick={() => setBrief((b) => ({ ...b, genre: c.name, subGenre: "" }))}
                            className={`rounded-full border px-2.5 py-1 text-micro ${
                              on
                                ? "border-primary bg-primary/10 text-ink"
                                : "border-line bg-elevated text-muted hover:border-primary/50 hover:text-ink"
                            }`}
                          >
                            {c.name}
                          </button>
                        );
                      })}
                  </div>
                </div>
              )}

              {/* AI 实时风向：不依赖写死的配方 */}
              <div className="mt-5 rounded-lg border border-primary/30 bg-primary/5 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-body text-ink">AI 题材风向</div>
                    <div className="mt-0.5 text-micro text-muted">
                      联网检索当下 {brief.channel} 风向，再由模型整理成可直接开写的题材
                    </div>
                  </div>
                  <button
                    className="btn-ghost shrink-0 text-micro"
                    onClick={() => fetchTrends(visibleTrends.length > 0)}
                    disabled={trendLoading}
                  >
                    {trendLoading ? "获取中…" : visibleTrends.length ? "换一批" : "获取题材"}
                  </button>
                </div>

                {visibleTrendNote && <p className="mt-2 text-micro leading-snug text-warn/90">{visibleTrendNote}</p>}

                {visibleTrends.length > 0 && (
                  <div className="mt-2.5 space-y-1.5">
                    {visibleTrends.map((t, i) => {
                      const on = brief.genre === t.genre && brief.subGenre === t.subGenre;
                      return (
                        <button
                          key={`${t.genre}-${t.subGenre}-${i}`}
                          onClick={() =>
                            setBrief((b) => ({ ...b, genre: t.genre, subGenre: t.subGenre, freeText: t.hook }))
                          }
                          className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                            on ? "border-primary bg-primary/10" : "border-line bg-elevated hover:border-primary/50"
                          }`}
                        >
                          <div className="flex items-baseline justify-between">
                            <span className="text-body text-ink">
                              {t.genre} · {t.subGenre}
                            </span>
                            {on && <span className="text-micro text-primary">已选</span>}
                          </div>
                          <p className="mt-0.5 text-micro leading-snug text-muted">{t.why}</p>
                          <p className="mt-1 text-micro leading-snug text-primary/80">开局：{t.hook}</p>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="genre">
                    题材大类（可自己写）
                  </label>
                  <input
                    id="genre"
                    className="input"
                    value={brief.genre}
                    onChange={(e) => setBrief((b) => ({ ...b, genre: e.target.value }))}
                    placeholder="例：玄幻 / 悬疑 / 现言"
                  />
                </div>
                <div>
                  <label className="label" htmlFor="subgenre">
                    具体流派（可自己写）
                  </label>
                  <input
                    id="subgenre"
                    className="input"
                    value={brief.subGenre}
                    onChange={(e) => setBrief((b) => ({ ...b, subGenre: e.target.value }))}
                    placeholder="例：规则怪谈 / 真假千金"
                  />
                </div>
              </div>

              <div className="mt-5 text-micro text-muted">内置配方（备选，写死的未必跟得上风向）</div>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {recipes
                  .filter((r) => r.channel === brief.channel)
                  .map((r) => {
                    const on = brief.genre === r.genre && brief.subGenre === r.subGenre;
                    return (
                      <button
                        key={r.id}
                        onClick={() => setBrief((b) => ({ ...b, genre: r.genre, subGenre: r.subGenre }))}
                        className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                          on
                            ? "border-primary bg-primary/10"
                            : "border-line bg-elevated hover:border-primary/50"
                        }`}
                      >
                        <div className="flex items-baseline justify-between">
                          <span className="text-body text-ink">{r.label}</span>
                          {on && <span className="text-micro text-primary">已选</span>}
                        </div>
                        <p className="mt-1 text-micro leading-snug text-muted">{r.why}</p>
                        {r.payload.definition && (
                          <details className="mt-1 text-micro text-faint">
                            <summary className="cursor-pointer text-primary/80">题材定义</summary>
                            <p className="mt-1 leading-relaxed">{r.payload.definition}</p>
                          </details>
                        )}
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {r.payload.tropes.slice(0, 3).map((t) => (
                            <span key={t} className="rounded bg-elevated px-1.5 py-0.5 text-2xs text-muted/80">
                              {t}
                            </span>
                          ))}
                        </div>
                      </button>
                    );
                  })}
              </div>

              {openingOptions.length > 0 && (
                <div className="mt-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="label">开局灵感（点一个当起点，可改；不要照抄）</span>
                    <div className="flex items-center gap-3">
                      <button
                        className="text-micro text-primary hover:underline disabled:opacity-40"
                        onClick={() => fetchAi("opening")}
                        disabled={aiBusy !== "" || trendLoading}
                        title="让 AI 结合频道/题材给一批新开局"
                      >
                        {aiBusy === "opening" ? "AI 思考中…" : aiOpenings.length ? "AI 换一批" : "AI 给点灵感"}
                      </button>
                      <button
                        className="text-micro text-primary hover:underline"
                        onClick={() => {
                          const list = openingOptions;
                          const pick = list[Math.floor(Math.random() * list.length)];
                          setBrief((b) => ({ ...b, freeText: pick }));
                        }}
                      >
                        随机换一个
                      </button>
                    </div>
                  </div>

                  {aiNote && <p className="mt-1 text-micro leading-snug text-warn/90">{aiNote}</p>}

                  {aiOpenings.length > 0 && (
                    <div className="mt-2 space-y-1.5">
                      {aiOpenings.map((o, i) => {
                        const on = brief.freeText === o.text;
                        return (
                          <button
                            key={`ai-${i}-${o.text}`}
                            onClick={() => setBrief((b) => ({ ...b, freeText: o.text }))}
                            className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                              on
                                ? "border-primary bg-primary/10 text-ink"
                                : "border-primary/30 bg-primary/5 text-muted hover:border-primary/60 hover:text-ink"
                            }`}
                          >
                            <div className="flex items-baseline gap-1.5">
                              <span className="text-micro text-primary">AI</span>
                              <span className="text-micro leading-relaxed">{o.text}</span>
                            </div>
                            {o.why && <p className="mt-0.5 text-micro leading-snug text-faint">{o.why}</p>}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="mt-2 space-y-1.5">
                    {openingOptions.map((l) => {
                      const on = brief.freeText === l;
                      return (
                        <button
                          key={l}
                          onClick={() => setBrief((b) => ({ ...b, freeText: l }))}
                          className={`w-full rounded-lg border px-3 py-2 text-left text-micro leading-relaxed transition-colors ${
                            on
                              ? "border-primary bg-primary/10 text-ink"
                              : "border-line bg-elevated text-muted hover:border-primary/50 hover:text-ink"
                          }`}
                        >
                          {l}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="mt-5">
                <label className="label" htmlFor="free">
                  或者，直接说你想写什么
                </label>
                <textarea
                  id="free"
                  className="input min-h-[72px] resize-y"
                  placeholder="例：一个被逐出宗门的杂役，靠一本残破账簿重启人生。"
                  value={brief.freeText}
                  onChange={(e) => setBrief((b) => ({ ...b, freeText: e.target.value }))}
                />
              </div>

              {categoryDef && (
                <div className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-body text-ink">题材定义 · {categoryDef.name}</span>
                    <span className="text-micro text-primary">番茄实时分类</span>
                  </div>
                  <p className="mt-1 text-micro leading-relaxed text-muted">{categoryDef.definition}</p>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {categoryDef.tropes.map((t) => (
                      <span key={t} className="rounded bg-elevated px-1.5 py-0.5 text-2xs text-muted/80">
                        {t}
                      </span>
                    ))}
                    {categoryDef.payoffs.map((t) => (
                      <span key={t} className="rounded bg-primary/10 px-1.5 py-0.5 text-2xs text-primary/80">
                        爽点 · {t}
                      </span>
                    ))}
                  </div>
                  <p className="mt-1.5 text-micro leading-relaxed text-warn/80">
                    雷区：{categoryDef.taboos.join("；")}
                  </p>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div>
              <h2 className="font-ui text-h2 font-semibold">打算写多长？</h2>
              <p className="mt-1 text-micro text-muted">这会决定卷的数量、上下文预算和最后的成本。</p>

              <div className="mt-5 grid gap-2 sm:grid-cols-4">
                {[
                  { n: 30, label: "30 章", hint: "短平快" },
                  { n: 60, label: "60 章", hint: "标准一本" },
                  { n: 120, label: "120 章", hint: "两卷以上" },
                  { n: 200, label: "200 章", hint: "长线连载" },
                ].map((o) => (
                  <button
                    key={o.n}
                    onClick={() => setBrief((b) => ({ ...b, targetChapters: o.n }))}
                    className={`rounded-lg border px-3 py-3 text-left ${
                      brief.targetChapters === o.n
                        ? "border-primary bg-primary/10"
                        : "border-line bg-elevated hover:border-primary/50"
                    }`}
                  >
                    <div className="text-body text-ink">{o.label}</div>
                    <div className="mt-0.5 text-micro text-muted">{o.hint}</div>
                  </button>
                ))}
              </div>

              <div className="mt-5">
                <label className="label" htmlFor="tc">
                  目标章数（可自己填）
                </label>
                <input
                  id="tc"
                  type="number"
                  min={5}
                  max={500}
                  className="input w-32"
                  value={brief.targetChapters}
                  onChange={(e) => setBrief((b) => ({ ...b, targetChapters: Number(e.target.value) }))}
                />
              </div>

              <div className="mt-4">
                <span className="label">单章字数</span>
                <div className="flex gap-2">
                  {[2000, 2300, 2600, 3000].map((w) => (
                    <button
                      key={w}
                      onClick={() => setBrief((b) => ({ ...b, chapterWords: w }))}
                      className={`rounded-lg border px-3 py-1.5 text-micro ${
                        brief.chapterWords === w
                          ? "border-primary bg-primary/10 text-ink"
                          : "border-line bg-elevated text-muted hover:border-primary/50"
                      }`}
                    >
                      {w} 字
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div>
              <h2 className="font-ui text-h2 font-semibold">主角是谁？</h2>
              <p className="mt-1 text-micro text-muted">
                缺陷比优点重要——读者跟着一个「会疼的人」走，不会跟着一个完美的人走。
              </p>

              <div className="mt-5">
                <label className="label" htmlFor="pname">
                  主角姓名（可留空，由 AI 命名；一旦填写会贯穿大纲、章纲与正文）
                </label>
                <input
                  id="pname"
                  className="input"
                  placeholder="例：陈砚"
                  value={brief.protagonistSeed.name ?? ""}
                  onChange={(e) =>
                    setBrief((b) => ({ ...b, protagonistSeed: { ...b.protagonistSeed, name: e.target.value } }))
                  }
                />
              </div>

              <div className="mt-3 flex items-center justify-between">
                <span className="text-micro text-muted">没灵感就让 AI 给几个，点一下整组填入</span>
                <button
                  className="text-micro text-primary hover:underline disabled:opacity-40"
                  onClick={() => fetchAi("protagonist")}
                  disabled={aiBusy !== ""}
                >
                  {aiBusy === "protagonist" ? "AI 思考中…" : aiSeeds.length ? "AI 换一批主角" : "AI 给几个主角"}
                </button>
              </div>
              {aiSeeds.length > 0 && (
                <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2">
                  {aiSeeds.map((s, i) => (
                    <button
                      key={`${s.name}-${i}`}
                      onClick={() =>
                        setBrief((b) => ({
                          ...b,
                          protagonistSeed: {
                            name: s.name,
                            archetype: s.archetype,
                            want: s.want,
                            flaw: s.flaw,
                            bottomLine: s.bottomLine,
                          },
                        }))
                      }
                      className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-left transition-colors hover:border-primary/60"
                    >
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-micro text-ink">{s.name}</span>
                        <span className="text-micro text-primary">{s.archetype}</span>
                      </div>
                      <div className="mt-0.5 text-micro text-muted">想要：{s.want}</div>
                      <div className="mt-0.5 text-micro text-warn/80">缺陷：{s.flaw}</div>
                    </button>
                  ))}
                </div>
              )}

              <div className="mt-5">
                <span className="label">原型</span>
                <div className="flex flex-wrap gap-1.5">
                  {ARCHETYPES.map((a) => {
                    const on = brief.protagonistSeed.archetype === a;
                    return (
                      <button
                        key={a}
                        onClick={() =>
                          setBrief((b) => ({ ...b, protagonistSeed: { ...b.protagonistSeed, archetype: a } }))
                        }
                        className={`rounded-full border px-3 py-1.5 text-micro ${
                          on ? "border-primary bg-primary/10 text-ink" : "border-line bg-elevated text-muted hover:border-primary/50"
                        }`}
                      >
                        {a}
                      </button>
                    );
                  })}
                </div>
                <input
                  className="input mt-2 text-micro"
                  value={brief.protagonistSeed.archetype ?? ""}
                  onChange={(e) =>
                    setBrief((b) => ({
                      ...b,
                      protagonistSeed: { ...b.protagonistSeed, archetype: e.target.value },
                    }))
                  }
                  placeholder="或者自己写一个原型，例如：被逐的守墓人"
                />
              </div>

              {recipe?.payload.protagonistSeeds && recipe.payload.protagonistSeeds.length > 0 && (
                <div className="mt-4">
                  <span className="label">这个题材可用的主角种子（点一下填完整）</span>
                  <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2">
                    {recipe.payload.protagonistSeeds.map((s) => (
                      <button
                        key={s.archetype}
                        onClick={() =>
                          setBrief((b) => ({
                            ...b,
                            protagonistSeed: {
                              name: b.protagonistSeed.name,
                              archetype: s.archetype,
                              want: s.want,
                              flaw: s.flaw,
                              bottomLine: s.bottomLine,
                            },
                          }))
                        }
                        className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                          brief.protagonistSeed.archetype === s.archetype
                            ? "border-primary bg-primary/10"
                            : "border-line bg-elevated hover:border-primary/50"
                        }`}
                      >
                        <div className="text-micro text-ink">{s.archetype}</div>
                        <div className="mt-0.5 text-micro text-muted">想要：{s.want}</div>
                        <div className="mt-0.5 text-micro text-warn/80">缺陷：{s.flaw}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="flaw">
                    他最大的缺陷（必须能让他吃亏）
                  </label>
                  <input
                    id="flaw"
                    className="input"
                    placeholder="例：太护短，为了一个不相干的人能把自己搭进去"
                    value={brief.protagonistSeed.flaw ?? ""}
                    onChange={(e) =>
                      setBrief((b) => ({ ...b, protagonistSeed: { ...b.protagonistSeed, flaw: e.target.value } }))
                    }
                  />
                </div>
                <div>
                  <label className="label" htmlFor="want">
                    他现在最想要什么（具体到眼前）
                  </label>
                  <input
                    id="want"
                    className="input"
                    placeholder="例：三日内凑齐妹妹的药钱"
                    value={brief.protagonistSeed.want ?? ""}
                    onChange={(e) =>
                      setBrief((b) => ({ ...b, protagonistSeed: { ...b.protagonistSeed, want: e.target.value } }))
                    }
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="label" htmlFor="bottom">
                    他的底线（什么事他宁死不做）
                  </label>
                  <input
                    id="bottom"
                    className="input"
                    placeholder="例：不拿女人和孩子做筹码"
                    value={brief.protagonistSeed.bottomLine ?? ""}
                    onChange={(e) =>
                      setBrief((b) => ({
                        ...b,
                        protagonistSeed: { ...b.protagonistSeed, bottomLine: e.target.value },
                      }))
                    }
                  />
                  <p className="mt-1 text-micro text-faint">这条会被写进全书契约，防止后期性格漂移。</p>
                </div>
              </div>
            </div>
          )}

          {step === 4 && (
            <div>
              <h2 className="font-ui text-h2 font-semibold">他凭什么翻盘？</h2>
              <p className="mt-1 text-micro text-muted">
                金手指必须有代价。没有代价的金手指，写到第 20 章就没戏可写了。
              </p>

              <div className="mt-5 grid gap-2 sm:grid-cols-2">
                {GF_TYPES.map((g) => {
                  const on = brief.gfPreference.type === g.type;
                  return (
                    <button
                      key={g.type}
                      onClick={() =>
                        setBrief((b) => ({ ...b, gfPreference: { ...b.gfPreference, type: g.type } }))
                      }
                      className={`rounded-lg border px-3 py-2.5 text-left ${
                        on ? "border-primary bg-primary/10" : "border-line bg-elevated hover:border-primary/50"
                      }`}
                    >
                      <div className="text-body text-ink">{g.label}</div>
                      <div className="mt-0.5 text-micro text-muted">{g.hint}</div>
                    </button>
                  );
                })}
              </div>

              <p className="mt-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-micro leading-relaxed text-warn/90">
                金手指不是越强越好：至少要写清 1 条限制、1 个代价、1 个弱点。没有代价的金手指，写到第 20 章就没戏可写了。
              </p>

              {recipe && recipe.payload.goldenFingers.length > 0 && (
                <div className="mt-5">
                  <span className="label">这个题材的常见做法（点一下直接用）</span>
                  <div className="space-y-1.5">
                    {recipe.payload.goldenFingers.map((g) => {
                      const on = brief.gfPreference.name === g.name;
                      return (
                        <button
                          key={g.name}
                          onClick={() =>
                            setBrief((b) => ({
                              ...b,
                              gfPreference: { ...b.gfPreference, type: g.type, name: g.name },
                            }))
                          }
                          className={`w-full rounded-lg border px-3 py-2 text-left ${
                            on ? "border-primary bg-primary/10" : "border-line bg-elevated hover:border-primary/50"
                          }`}
                        >
                          <div className="flex items-baseline gap-2">
                            <span className="text-body text-ink">{g.name}</span>
                            <span className="text-micro text-primary">{g.type}</span>
                          </div>
                          <div className="mt-0.5 text-micro text-muted">{g.oneLiner}</div>
                          <div className="mt-0.5 text-micro text-warn">代价：{g.cost}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="mt-4">
                <label className="label" htmlFor="gfname">
                  或者自己起一个
                </label>
                <input
                  id="gfname"
                  className="input"
                  placeholder="例：一本记下名字就能看见对方死法的账簿"
                  value={brief.gfPreference.name ?? ""}
                  onChange={(e) =>
                    setBrief((b) => ({ ...b, gfPreference: { ...b.gfPreference, name: e.target.value } }))
                  }
                />
              </div>
            </div>
          )}

          {step === 5 && (
            <div>
              <h2 className="font-ui text-h2 font-semibold">读者要看什么？</h2>
              <p className="mt-1 text-micro text-muted">
                选 2–3 个就够，选太多会互相打架。这里会混入题材特有的爽点，也可以自己写。
              </p>

              <div className="mt-5 flex flex-wrap gap-1.5">
                {hookOptions.map((h) => {
                  const on = brief.hookPreference.includes(h);
                  return (
                    <button
                      key={h}
                      onClick={() =>
                        setBrief((b) => ({
                          ...b,
                          hookPreference: on
                            ? b.hookPreference.filter((x) => x !== h)
                            : [...b.hookPreference, h],
                        }))
                      }
                      className={`rounded-full border px-3 py-1.5 text-micro ${
                        on ? "border-primary bg-primary/10 text-ink" : "border-line bg-elevated text-muted hover:border-primary/50"
                      }`}
                    >
                      {h}
                    </button>
                  );
                })}
              </div>

              <div className="mt-3 flex gap-2">
                <input
                  className="input text-micro"
                  value={customHook}
                  onChange={(e) => setCustomHook(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addCustomHook();
                    }
                  }}
                  placeholder="自定义爽点，例如：当众验尸翻案"
                />
                <button className="btn-ghost shrink-0 text-micro" onClick={addCustomHook}>
                  添加
                </button>
              </div>

              <div className="mt-6">
                <span className="label">节奏强度</span>
                <div className="space-y-1.5">
                  {INTENSITY.map((i) => {
                    const on = brief.commercialIntensity === i.v;
                    return (
                      <button
                        key={i.v}
                        onClick={() => setBrief((b) => ({ ...b, commercialIntensity: i.v }))}
                        className={`w-full rounded-lg border px-3 py-2.5 text-left ${
                          on ? "border-primary bg-primary/10" : "border-line bg-elevated hover:border-primary/50"
                        }`}
                      >
                        <div className="text-body text-ink">{i.label}</div>
                        <div className="mt-0.5 text-micro text-muted">{i.desc}</div>
                      </button>
                    );
                  })}
                </div>
                {brief.commercialIntensity === "soft" && (
                  <p className="mt-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-micro text-warn">
                    选了「弱」：爽点和章末钩子会变成建议而非硬门禁。番茄/七猫上这类写法大概率留不住人。
                  </p>
                )}
              </div>

              <div className="mt-5">
                <label className="label" htmlFor="tone">
                  叙事语气
                </label>
                <select
                  id="tone"
                  className="input"
                  value={brief.tone}
                  onChange={(e) => setBrief((b) => ({ ...b, tone: e.target.value }))}
                >
                  <option value="terse">简洁利落（匕首般锋利）</option>
                  <option value="suspense">悬疑紧张（短句 + 留白）</option>
                  <option value="hot">热血激昂（短促、爱用感叹）</option>
                  <option value="lush">华丽铺陈（古典文学感）</option>
                </select>
              </div>
            </div>
          )}

          {step === 6 && (
            <div>
              <h2 className="font-ui text-h2 font-semibold">确认立项</h2>
              <p className="mt-1 text-micro text-muted">
                前 5 步已经自动保存。确认后会把立项标记为「已确认」，并生成 13 块总览草稿；总览不会自动提交，仍然可以逐块改、逐块重生成。
              </p>

              <div className="mt-4 rounded-lg border border-line bg-surface2 p-3">
                <div className="flex items-baseline justify-between">
                  <span className="text-micro font-medium text-ink">立项摘要</span>
                  <span className="text-micro text-muted">{projectId ? "已保存" : "尚未创建"}</span>
                </div>
                <dl className="mt-2 grid gap-x-4 gap-y-1.5 text-micro sm:grid-cols-2">
                  <div>
                    <dt className="text-muted">作品名</dt>
                    <dd className="text-ink">{title.trim() || "未命名"}</dd>
                  </div>
                  <div>
                    <dt className="text-muted">频道 / 题材</dt>
                    <dd className="text-ink">
                      {brief.channel} · {brief.genre || "未选"}
                      {brief.subGenre ? ` · ${brief.subGenre}` : ""}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">体量</dt>
                    <dd className="text-ink">
                      {brief.targetChapters} 章 × 约 {brief.chapterWords} 字
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">节奏 / 语气</dt>
                    <dd className="text-ink">
                      {INTENSITY.find((i) => i.v === brief.commercialIntensity)?.label ?? brief.commercialIntensity}
                      {" · "}
                      {TONE_LABEL[brief.tone] ?? brief.tone}
                    </dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-muted">主角</dt>
                    <dd className="text-ink">
                      {brief.protagonistSeed.name ? `${brief.protagonistSeed.name} · ` : ""}
                      {brief.protagonistSeed.archetype || "未填"}
                      {" · 想要："}
                      {brief.protagonistSeed.want || "—"}
                      {" · 缺陷："}
                      {brief.protagonistSeed.flaw || "—"}
                      {" · 底线："}
                      {brief.protagonistSeed.bottomLine || "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">金手指</dt>
                    <dd className="text-ink">
                      {GF_TYPES.find((g) => g.type === brief.gfPreference.type)?.label ?? "未选"}
                      {brief.gfPreference.name ? ` · ${brief.gfPreference.name}` : ""}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">爽点</dt>
                    <dd className="text-ink">{brief.hookPreference.join("、") || "未选"}</dd>
                  </div>
                  {parseList(mustRaw).length > 0 && (
                    <div>
                      <dt className="text-muted">必须有</dt>
                      <dd className="text-ink">{parseList(mustRaw).join("、")}</dd>
                    </div>
                  )}
                  {parseList(avoidRaw).length > 0 && (
                    <div>
                      <dt className="text-muted">绝对不要</dt>
                      <dd className="text-ink">{parseList(avoidRaw).join("、")}</dd>
                    </div>
                  )}
                </dl>
                {(recipe?.payload.definition || categoryDef?.definition) && (
                  <details className="mt-2 border-t border-line pt-2 text-micro text-faint">
                    <summary className="cursor-pointer text-primary/80">题材定义（生成时会作为契约）</summary>
                    <p className="mt-1 leading-relaxed">
                      {recipe?.payload.definition ?? categoryDef?.definition}
                    </p>
                  </details>
                )}
                <div className="mt-2 flex flex-wrap gap-3 border-t border-line pt-2 text-micro">
                  <button className="text-primary hover:underline" onClick={() => setStep(1)}>
                    改方向
                  </button>
                  <button className="text-primary hover:underline" onClick={() => setStep(3)}>
                    改主角
                  </button>
                  <button className="text-primary hover:underline" onClick={() => setStep(4)}>
                    改金手指
                  </button>
                  <button className="text-primary hover:underline" onClick={() => setStep(5)}>
                    改爽点
                  </button>
                </div>
              </div>

              <div className="mt-5 grid gap-3">
                {brief.freeText && (
                  <div className="rounded-lg border border-line bg-surface2 p-3">
                    <div className="text-micro text-muted">你写的方向</div>
                    <p className="mt-1 text-micro leading-relaxed text-ink">{brief.freeText}</p>
                  </div>
                )}
                <div>
                  <label className="label" htmlFor="must">
                    必须要有的元素（逗号分隔）
                  </label>
                  <input
                    id="must"
                    className="input"
                    placeholder="例：师门、账房、一个姓陈的师兄"
                    value={mustRaw}
                    onChange={(e) => setMustRaw(e.target.value)}
                    onBlur={() => commitList("mustHave", mustRaw)}
                  />
                </div>
                <div>
                  <label className="label" htmlFor="avoid">
                    绝对不要的（逗号分隔）
                  </label>
                  <input
                    id="avoid"
                    className="input"
                    placeholder="例：重生、系统、后宫"
                    value={avoidRaw}
                    onChange={(e) => setAvoidRaw(e.target.value)}
                    onBlur={() => commitList("avoid", avoidRaw)}
                  />
                </div>
              </div>

              {missing.length > 0 && (
                <p className="mt-4 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-micro text-warn">
                  还缺：{missing.join("、")}
                </p>
              )}
            </div>
          )}

          {err && (
            <p className="mt-4 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-micro text-danger">
              {err}
            </p>
          )}

          <div className="mt-6 flex items-center justify-between border-t border-line pt-4">
            <button
              className="btn-quiet"
              onClick={() => setStep((s) => Math.max(1, s - 1))}
              disabled={step === 1 || busy}
            >
              上一步
            </button>
            <div className="flex items-center gap-2">
              <span className="text-micro text-muted">第 {step} / 6 步</span>
              {step < 6 ? (
                <button className="btn-primary" onClick={goNext} disabled={!canNext || busy}>
                  {busy ? "保存中…" : "下一步"}
                </button>
              ) : (
                <button className="btn-primary" onClick={finish} disabled={busy || missing.length > 0}>
                  {busy ? "确认中…" : "确认立项，生成总览"}
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

export default function WizardPage() {
  return (
    <Suspense fallback={<div className="p-10 text-body text-muted">加载中…</div>}>
      <WizardInner />
    </Suspense>
  );
}
