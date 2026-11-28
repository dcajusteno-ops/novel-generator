"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ChapterPreview } from "./chapter-preview";

interface Stage {
  id: string;
  label: string;
  desc: string;
  group: "foundation" | "opening" | "spine" | "body";
  href: string;
  cost: "cheap" | "std" | "heavy";
  status: "locked" | "ready" | "running" | "needs_review" | "done" | "stale";
  detail: string;
}

interface WrittenChapter {
  chapterIdx: number;
  wordCount: number;
  status: string;
  updatedAt: number;
}

interface HubData {
  project: {
    id: string;
    title: string;
    channel: string;
    genre: string;
    targetChapters: number;
    chapterWords?: number;
    phase: string;
  };
  stages: Stage[];
  completeness: number;
  next: { stage: Stage; why: string } | null;
  written: WrittenChapter[];
  writtenCount: number;
  nextChapterIdx: number;
  coverVersion: number | null;
  coverPrompt?: string | null;
  coverProvider?: string | null;
  coverModel?: string | null;
  coverStyle?: string | null;
  coverComposition?: string | null;
}

interface ProjectStats {
  totalWords: number;
  writtenChapters: number;
  targetWords: number;
  chapterWords: number;
  volumes: { idx: number; title: string; from: number; to: number; words: number }[];
}

interface ProjectHealth {
  chapters: number;
  words: number;
  settle: { pending: number; clean: number; settled: number; unresolved: number; skipped: number; unsettled?: number; lastAt: number };
  audit: { errors: number; warnings: number; unverified: number; at: number } | null;
  contracts: {
    book: { errors: number; stale: number; total: number };
    volume: { errors: number; stale: number; total: number };
    chapter: { errors: number; stale: number; total: number };
  };
  needsReview: number;
}

function formatWords(n: number | undefined): string {
  return (n ?? 0).toLocaleString("zh-CN");
}

const STATUS_LABEL: Record<string, string> = {
  ready: "未开始",
  running: "生成中",
  needs_review: "待审阅",
  done: "已完成",
  stale: "依据已更新",
  locked: "待前置",
};

const STAGE_DOT: Record<string, string> = {
  done: "bg-ok",
  needs_review: "bg-warn",
  running: "bg-accent",
  stale: "bg-warn/70",
  ready: "bg-muted/35",
  locked: "bg-muted/20",
};

const GROUP_LABEL: Record<Stage["group"], string> = {
  foundation: "打底",
  opening: "开篇",
  spine: "骨架",
  body: "正文",
};

function shortTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function WorkbenchPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params.id;
  const [data, setData] = useState<HubData | null>(null);
  const [stats, setStats] = useState<ProjectStats | null>(null);
  const [health, setHealth] = useState<ProjectHealth | null>(null);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [coverVersion, setCoverVersion] = useState<number | null>(null);
  const [coverBusy, setCoverBusy] = useState(false);
  const [coverError, setCoverError] = useState<string | null>(null);
  const [coverPrompt, setCoverPrompt] = useState<string | null>(null);
  const [coverProvider, setCoverProvider] = useState<string | null>(null);
  const [coverStyle, setCoverStyle] = useState("anime");
  const [coverComposition, setCoverComposition] = useState("typographic");

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/hub`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: HubData; error?: { message: string } };
    if (json.ok && json.data) {
      setData(json.data);
      setCoverVersion(json.data.coverVersion ?? null);
      setCoverPrompt(json.data.coverPrompt ?? null);
      setCoverProvider(json.data.coverProvider ?? null);
      if (json.data.coverStyle) setCoverStyle(json.data.coverStyle);
      if (json.data.coverComposition) setCoverComposition(json.data.coverComposition);
    } else setError(json.error?.message ?? "加载失败");
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // 连续性健康：结算/检测/契约的整本汇总，10 秒刷新
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(`/api/projects/${id}/health`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: ProjectHealth };
        if (alive && json.ok && json.data) setHealth(json.data);
      } catch {
        /* 忽略健康检查失败 */
      }
    };
    void tick();
    const timer = setInterval(tick, 10000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);

  // 全书字数：与侧栏一样 5 秒轮询，保证生成时实时增长
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(`/api/projects/${id}/stats`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: ProjectStats };
        if (alive && json.ok && json.data) setStats(json.data);
      } catch {
        /* 忽略统计失败 */
      }
    };
    void tick();
    const timer = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);

  async function makeCover() {
    setCoverBusy(true);
    setCoverError(null);
    try {
      const res = await fetch(`/api/projects/${id}/cover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ style: coverStyle, composition: coverComposition }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          version: number;
          prompt: string;
          style: string;
          stylePreset?: string;
          composition?: string;
          provider: string;
          model: string;
        };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "封面生成失败");
      setCoverVersion(json.data.version);
      setCoverPrompt(json.data.prompt);
      setCoverProvider(json.data.provider);
      if (json.data.stylePreset) setCoverStyle(json.data.stylePreset);
      if (json.data.composition) setCoverComposition(json.data.composition);
    } catch (e) {
      setCoverError((e as Error).message);
    } finally {
      setCoverBusy(false);
    }
  }

  if (!data) {
    return (
      <main className="px-6 py-16">
        <p className="text-sm text-muted">{error ?? "加载中…"}</p>
      </main>
    );
  }

  const { project, stages, completeness, next, written, writtenCount, nextChapterIdx } = data;
  const latest = written.slice(0, 6);  const wordPct =
    stats && stats.targetWords > 0 ? Math.min(100, Math.round((stats.totalWords / stats.targetWords) * 100)) : 0;
  const avgWords = stats && stats.writtenChapters > 0 ? Math.round(stats.totalWords / stats.writtenChapters) : 0;
  const maxVolWords = Math.max(1, ...(stats?.volumes.map((v) => v.words) ?? [0]));

  return (
    <main className="mx-auto max-w-6xl px-6 py-6">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-ui text-xl font-semibold">{project.title}</h1>
          <div className="mt-1 text-2xs text-muted">
            {[project.channel, project.genre].filter(Boolean).join(" · ")} · {project.targetChapters} 章 × 约{" "}
            {project.chapterWords ?? 2300} 字
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link href={`/projects/${id}/opening`} className="btn-ghost text-2xs">
            黄金三章
          </Link>
          <button className="btn-primary text-2xs" onClick={() => router.push(`/projects/${id}/chapters/${nextChapterIdx}`)}>
            继续写第 {nextChapterIdx} 章 →
          </button>
        </div>
      </div>

      {next && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl2 border border-primary/35 bg-primary/8 px-4 py-3">
          <div>
            <span className="text-2xs text-primary">下一步</span>
            <div className="mt-0.5 text-sm text-ink">
              {next.stage.label}
              <span className="ml-2 text-2xs text-muted">{next.why}</span>
            </div>
          </div>
          <button className="btn-primary text-2xs" onClick={() => router.push(next.stage.href)}>
            去{next.stage.status === "needs_review" ? "审阅" : "处理"}
          </button>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        <div className="min-w-0 space-y-4">
          <section className="card p-4">
            <div className="mb-2 flex items-baseline justify-between">
              <h2 className="text-xs font-medium text-muted">最近写过的章</h2>
              <Link href={`/projects/${id}/chapters/${nextChapterIdx}`} className="text-2xs text-primary hover:underline">
                继续写 →
              </Link>
            </div>
            {latest.length === 0 ? (
              <div className="rounded-lg border border-line bg-elevated px-4 py-8 text-center">
                <p className="text-xs text-muted">还没有正文</p>
                <p className="mt-1 text-2xs text-muted/60">先确认开篇方案，再从黄金三章开始写</p>
                <Link href={`/projects/${id}/opening`} className="btn-primary mt-3 text-2xs">
                  去开篇方案
                </Link>
              </div>
            ) : (
              <div className="divide-y divide-line">
                {latest.map((c) => (
                  <div key={c.chapterIdx}>
                    <div className="flex items-center gap-3 px-1 py-2 hover:bg-elevated/60">
                      <span className="w-14 shrink-0 text-2xs text-muted/70">第 {c.chapterIdx} 章</span>
                      <button
                        className="min-w-0 flex-1 truncate text-left text-xs text-ink hover:text-primary"
                        onClick={() => setPreviewIdx(previewIdx === c.chapterIdx ? null : c.chapterIdx)}
                        title="点开预览正文，不用离开工作台"
                      >
                        {c.wordCount} 字
                        <span className="ml-2 text-2xs text-muted/60">{c.status}</span>
                      </button>
                      <span className="shrink-0 text-2xs text-muted/45">{shortTime(c.updatedAt)}</span>
                      <button
                        className="shrink-0 text-2xs text-primary"
                        onClick={() => setPreviewIdx(previewIdx === c.chapterIdx ? null : c.chapterIdx)}
                      >
                        {previewIdx === c.chapterIdx ? "收起" : "预览"}
                      </button>
                      <Link
                        href={`/projects/${id}/chapters/${c.chapterIdx}`}
                        className="shrink-0 text-2xs text-primary"
                      >
                        打开 →
                      </Link>
                    </div>
                    {previewIdx === c.chapterIdx && (
                      <div className="pb-2">
                        <ChapterPreview projectId={id} chapterIdx={c.chapterIdx} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card p-4">
            <div className="mb-2 flex items-baseline justify-between">
              <h2 className="text-xs font-medium text-muted">全部阶段 · 随时可进入</h2>
              <span className="text-2xs text-muted/50">不再按步骤锁死</span>
            </div>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {stages.map((s) => (
                <Link
                  key={s.id}
                  href={s.href}
                  className="flex items-center gap-2 rounded-lg border border-line bg-elevated px-3 py-2 transition-colors hover:border-primary/60"
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STAGE_DOT[s.status] ?? STAGE_DOT.ready}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-xs text-ink">{s.label}</span>
                      <span className="shrink-0 text-2xs text-muted/50">{GROUP_LABEL[s.group]}</span>
                    </div>
                    <div className="mt-0.5 flex items-baseline justify-between gap-2 text-2xs text-muted/60">
                      <span className="truncate">{s.detail}</span>
                      <span className="shrink-0">{STATUS_LABEL[s.status] ?? s.status}</span>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          </section>
        </div>

        <aside className="space-y-3">
          <section className="card p-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-medium text-muted">封面</h2>
              <button
                className="text-2xs text-primary hover:underline disabled:opacity-40"
                onClick={makeCover}
                disabled={coverBusy}
              >
                {coverBusy ? "绘制中…" : coverVersion ? "换一张" : "生成封面"}
              </button>
            </div>
            <div className="relative mt-2 aspect-[2/3] overflow-hidden rounded-lg border border-line bg-gradient-to-br from-primary/25 via-surface to-accent/10">
              {coverVersion ? (
                <img
                  src={`/api/projects/${id}/cover?v=${coverVersion}`}
                  alt={`${project.title} 封面`}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full items-center justify-center">
                  <span className="font-prose text-4xl text-primary-ink/70">{project.title.slice(0, 1)}</span>
                </div>
              )}
              {coverComposition === "typographic" ? (
                <div className="absolute inset-0 flex flex-col justify-between bg-gradient-to-b from-black/35 via-black/5 to-black/60 p-3">
                  <div className="text-[9px] uppercase tracking-[0.24em] text-white/65">
                    {[project.genre, "NOVEL"].filter(Boolean).join(" · ")}
                  </div>
                  <div>
                    <div className="font-prose text-[22px] leading-[1.25] text-white drop-shadow">{project.title}</div>
                    <div className="mt-2 h-px w-8 bg-white/70" />
                    <div className="mt-1.5 text-[9px] tracking-[0.2em] text-white/60">
                      {[project.channel, project.genre].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="absolute inset-x-0 bottom-0 bg-[#150f1a]/95 px-3 pb-3 pt-2.5">
                  <div className="font-prose text-lg leading-tight text-white drop-shadow">{project.title}</div>
                  <div className="mt-0.5 text-2xs text-white/70">
                    {[project.channel, project.genre].filter(Boolean).join(" · ")}
                  </div>
                </div>
              )}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <label className="shrink-0 text-[10px] text-muted/60" htmlFor="cover-composition">
                构图
              </label>
              <select
                id="cover-composition"
                className="input flex-1 py-1 text-2xs"
                value={coverComposition}
                onChange={(e) => setCoverComposition(e.target.value)}
                disabled={coverBusy}
              >
                <option value="typographic">文字海报（无人物）</option>
                <option value="scenery">场景封面（无人物）</option>
                <option value="character">人物封面</option>
              </select>
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <label className="shrink-0 text-[10px] text-muted/60" htmlFor="cover-style">
                画风
              </label>
              <select
                id="cover-style"
                className="input flex-1 py-1 text-2xs"
                value={coverStyle}
                onChange={(e) => setCoverStyle(e.target.value)}
                disabled={coverBusy}
              >
                <option value="anime">二次元 / 日系轻小说</option>
                <option value="guofeng">国风 / 东方幻想</option>
                <option value="cinematic">电影感 / 半写实</option>
                <option value="realistic">写实 / 摄影质感</option>
              </select>
            </div>
            <p className="mt-1.5 text-[10px] leading-relaxed text-muted/55">
              提示词由小说信息自动生成。生图：
              {coverProvider === "cloudflare" ? "Cloudflare Workers AI" : "Pollinations"} ·{" "}
              <Link href="/settings/image" className="text-primary/80 hover:underline">
                生图设置
              </Link>
            </p>
            {coverPrompt && (
              <details className="mt-1 text-[10px] text-muted/60">
                <summary className="cursor-pointer text-primary/80">查看自动生成的提示词</summary>
                <p className="mt-1 max-h-32 overflow-auto leading-relaxed">{coverPrompt}</p>
              </details>
            )}
            {coverError && (
              <div className="mt-2 rounded border border-danger/40 bg-danger/10 px-2 py-1 text-[10px] text-danger">
                {coverError}
              </div>
            )}
          </section>

          <section className="card p-4">
            <h2 className="mb-2 text-xs font-medium text-muted">进度</h2>
            <div className="flex items-baseline justify-between text-2xs text-muted">
              <span>总完成度</span>
              <span className="text-sm text-ink">{completeness}%</span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-elevated">
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${completeness}%` }} />
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <div className="rounded-lg border border-line bg-elevated px-2.5 py-2">
                <div className="text-2xs text-muted">已写正文</div>
                <div className="mt-0.5 text-sm text-ink">
                  {writtenCount} <span className="text-2xs text-muted">/ {project.targetChapters} 章</span>
                </div>
              </div>
              <div className="rounded-lg border border-line bg-elevated px-2.5 py-2">
                <div className="text-2xs text-muted">待写起点</div>
                <div className="mt-0.5 text-sm text-ink">第 {nextChapterIdx} 章</div>
              </div>
            </div>
          </section>

          <section className="card p-4">
            <div className="flex items-baseline justify-between">
              <h2 className="text-xs font-medium text-muted">连续性健康</h2>
              <span className="text-[10px] text-muted/45">10 秒刷新</span>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-1.5">
              <Link
                href={`/projects/${id}/chapters`}
                className="rounded-lg border border-line bg-elevated px-2 py-1.5 hover:border-warn/40"
                title="章末结算待处理的章；点进章纲页批量重结算"
              >
                <div className="text-[10px] text-muted/60">结算待处理</div>
                <div className={`mt-0.5 text-sm ${(health?.settle.unresolved ?? 0) > 0 ? "text-warn" : "text-ink"}`}>
                  {health ? health.settle.unresolved : "—"}
                </div>
              </Link>
              <Link
                href={`/projects/${id}/audit`}
                className="rounded-lg border border-line bg-elevated px-2 py-1.5 hover:border-primary/40"
                title="最近一次全书检测的错误数"
              >
                <div className="text-[10px] text-muted/60">检测错误</div>
                <div className={`mt-0.5 text-sm ${(health?.audit?.errors ?? 0) > 0 ? "text-danger" : "text-ink"}`}>
                  {health?.audit ? health.audit.errors : "—"}
                </div>
              </Link>
              <Link
                href={`/projects/${id}/outline`}
                className="rounded-lg border border-line bg-elevated px-2 py-1.5 hover:border-accent/40"
                title="总纲/卷纲/章纲契约校验失败数"
              >
                <div className="text-[10px] text-muted/60">契约错误</div>
                <div
                  className={`mt-0.5 text-sm ${
                    (health?.contracts.book.errors ?? 0) +
                      (health?.contracts.volume.errors ?? 0) +
                      (health?.contracts.chapter.errors ?? 0) >
                    0
                      ? "text-warn"
                      : "text-ink"
                  }`}
                >
                  {health
                    ? health.contracts.book.errors + health.contracts.volume.errors + health.contracts.chapter.errors
                    : "—"}
                </div>
              </Link>
            </div>
            <div className="mt-2 flex items-baseline justify-between text-[10px] text-muted/50">
              <span>
                已对平 {health ? health.settle.clean + health.settle.settled : "—"} / {health?.chapters ?? "—"} 章
              </span>
              <span>待审阅 {health?.needsReview ?? "—"} 章</span>
            </div>
            {health?.audit && (
              <div className="mt-1 text-[10px] text-muted/45">
                上次检测 {shortTime(health.audit.at)} · {health.audit.errors} 错 {health.audit.warnings} 警
              </div>
            )}
          </section>

          <section className="card p-4">
            <div className="flex items-baseline justify-between">
              <h2 className="text-xs font-medium text-muted">字数统计</h2>
              <span className="text-[10px] text-muted/45">5 秒刷新</span>
            </div>
            <div className="mt-1 flex items-baseline gap-1">
              <span className="font-ui text-2xl text-ink">{formatWords(stats?.totalWords)}</span>
              <span className="text-2xs text-muted">字</span>
            </div>
            <div className="mt-0.5 text-2xs text-muted/60">
              目标 {formatWords(stats?.targetWords)} 字{stats ? ` · 完成 ${wordPct}%` : ""}
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-elevated">
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${wordPct}%` }} />
            </div>
            <div className="mt-2 flex items-baseline justify-between text-2xs text-muted/70">
              <span>已写 {stats?.writtenChapters ?? writtenCount} 章</span>
              <span>平均 {avgWords.toLocaleString("zh-CN")} 字/章</span>
            </div>
            {(stats?.volumes.length ?? 0) > 0 && (
              <div className="mt-3 space-y-1.5 border-t border-line pt-2">
                <div className="text-[10px] text-muted/55">分卷字数</div>
                {stats!.volumes.map((v) => (
                  <div key={v.idx}>
                    <div className="flex items-baseline justify-between gap-2 text-2xs">
                      <span className="min-w-0 truncate text-muted">
                        第 {v.idx} 卷 {v.title}
                      </span>
                      <span className="shrink-0 text-ink/80">{formatWords(v.words)}</span>
                    </div>
                    <div className="mt-0.5 h-1 overflow-hidden rounded bg-elevated">
                      <div
                        className="h-full rounded bg-primary/60"
                        style={{ width: `${Math.round((v.words / maxVolWords) * 100)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card p-4">
            <h2 className="mb-2 text-xs font-medium text-muted">快捷入口</h2>
            <div className="space-y-1">
              <Link href={`/projects/${id}/chapters/${nextChapterIdx}`} className="block rounded px-1 py-1 text-xs text-primary hover:bg-elevated">
                写第 {nextChapterIdx} 章 →
              </Link>
              <Link href={`/projects/${id}/chapters`} className="block rounded px-1 py-1 text-xs text-primary hover:bg-elevated">
                排章纲 →
              </Link>
              <Link href={`/projects/${id}/outline`} className="block rounded px-1 py-1 text-xs text-primary hover:bg-elevated">
                全书大纲 / 卷纲 →
              </Link>
              <Link href={`/projects/${id}/opening`} className="block rounded px-1 py-1 text-xs text-primary hover:bg-elevated">
                开篇方案与黄金三章 →
              </Link>
              <Link href={`/projects/new?id=${id}`} className="block rounded px-1 py-1 text-xs text-primary hover:bg-elevated">
                改立项方向 →
              </Link>
            </div>
          </section>

          <section className="card p-4">
            <h2 className="mb-1 text-xs font-medium text-muted">导出</h2>
            <p className="mb-2 text-[10px] leading-relaxed text-muted/70">
              平台上传用 TXT / 分章 ZIP；投稿用 Word；阅读、打印用 PDF。
            </p>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ["txt-platform", "平台整本 TXT"],
                  ["zip", "分章 ZIP"],
                  ["docx", "Word"],
                  ["pdf", "PDF"],
                  ["epub", "EPUB"],
                ] as const
              ).map(([fmt, label]) => (
                <a key={fmt} className="btn-quiet text-2xs" href={`/api/projects/${id}/export?format=${fmt}`} download>
                  {label}
                </a>
              ))}
            </div>
            <p className="mt-2 text-[10px] text-muted/50">PDF 要调本机浏览器排版，点完等几秒。</p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {(
                [
                  ["md", "全本 Markdown"],
                  ["txt", "纯文本"],
                  ["skill-bundle", "技能目录"],
                ] as const
              ).map(([fmt, label]) => (
                <button
                  key={fmt}
                  className="btn-quiet text-2xs"
                  onClick={async () => {
                    const res = await fetch(`/api/projects/${id}/export`, {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ format: fmt }),
                    });
                    const json = (await res.json()) as {
                      ok: boolean;
                      data?: { path?: string; files?: string[]; chapters: number };
                      error?: { message: string };
                    };
                    if (json.ok && json.data) {
                      setExportMsg(`${label}：${json.data.chapters} 章 → ${json.data.path}`);
                    } else {
                      setExportMsg(json.error?.message ?? "导出失败");
                    }
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {exportMsg && (
              <div className="mt-2 break-all rounded border border-ok/30 bg-ok/10 px-2 py-1 font-mono text-[10px] text-ok">
                {exportMsg}
              </div>
            )}
          </section>
        </aside>
      </div>

      <p className="mt-6 text-2xs text-muted/40">
        所有阶段都可在左侧直接进入；生成中的任务不会锁住其它页面。
      </p>
    </main>
  );
}
