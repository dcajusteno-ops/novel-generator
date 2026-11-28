"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ChapterPreview } from "./chapter-preview";
import { EmptyState, PageHeader, Panel, ProgressBar, Stat } from "@/components/ui/primitives";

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

/** 阶段状态 → 中文；章节状态与之共用一张表，避免英文直出 */
const STATUS_LABEL: Record<string, string> = {
  ready: "未开始",
  running: "生成中",
  queued: "排队中",
  streaming: "生成中",
  needs_review: "待审阅",
  done: "已完成",
  stale: "依据已更新",
  locked: "待前置",
  draft: "草稿",
  generated: "已生成",
  accepted: "已通过",
  deslopped: "已去AI味",
};

const STAGE_DOT: Record<string, string> = {
  done: "bg-ok",
  needs_review: "bg-warn",
  running: "bg-accent animate-pulse",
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
      <main>
        <p className="text-small text-muted">{error ?? "加载中…"}</p>
      </main>
    );
  }

  const { project, stages, completeness, next, written, writtenCount, nextChapterIdx } = data;
  const latest = written.slice(0, 6);
  const wordPct =
    stats && stats.targetWords > 0 ? Math.min(100, Math.round((stats.totalWords / stats.targetWords) * 100)) : 0;
  const avgWords = stats && stats.writtenChapters > 0 ? Math.round(stats.totalWords / stats.writtenChapters) : 0;
  const maxVolWords = Math.max(1, ...(stats?.volumes.map((v) => v.words) ?? [0]));
  const contractErrors = health
    ? health.contracts.book.errors + health.contracts.volume.errors + health.contracts.chapter.errors
    : 0;

  return (
    <main>
      <PageHeader
        title={project.title}
        desc={
          <>
            {[project.channel, project.genre].filter(Boolean).join(" · ") || "未选题材"} · {project.targetChapters}{" "}
            章 × 约 {project.chapterWords ?? 2300} 字
          </>
        }
        actions={
          <>
            <Link href={`/projects/${id}/opening`} className="btn-secondary btn-sm">
              黄金三章
            </Link>
            <button
              className="btn-primary"
              onClick={() => router.push(`/projects/${id}/chapters/${nextChapterIdx}`)}
            >
              继续写第 {nextChapterIdx} 章 →
            </button>
          </>
        }
      />

      {next && (
        <section className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/35 bg-primary/[0.08] px-4 py-3">
          <div className="min-w-0">
            <span className="text-2xs font-medium text-primary">下一步</span>
            <div className="mt-0.5 text-body text-ink">
              {next.stage.label}
              <span className="ml-2 text-micro text-muted">{next.why}</span>
            </div>
          </div>
          <button className="btn-primary btn-sm" onClick={() => router.push(next.stage.href)}>
            去{next.stage.status === "needs_review" ? "审阅" : "处理"}
          </button>
        </section>
      )}

      <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        {/* ================= 主栏 ================= */}
        <div className="min-w-0 space-y-5">
          <Panel
            title="最近写过的章"
            desc="按更新时间倒序，点字数可在原地预览正文"
            actions={
              <Link href={`/projects/${id}/chapters/${nextChapterIdx}`} className="btn-quiet btn-sm">
                继续写 →
              </Link>
            }
            bodyClass="panel-body-tight"
          >
            {latest.length === 0 ? (
              <EmptyState
                title="还没有正文"
                desc="先确认开篇方案，再从黄金三章开始写。"
                action={
                  <Link href={`/projects/${id}/opening`} className="btn-primary btn-sm">
                    去开篇方案
                  </Link>
                }
              />
            ) : (
              <div className="divide-y divide-line/70">
                {latest.map((c) => {
                  const open = previewIdx === c.chapterIdx;
                  return (
                    <div key={c.chapterIdx}>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5">
                        <span className="w-16 shrink-0 text-micro tabular-nums text-faint">第 {c.chapterIdx} 章</span>
                        <button
                          className="min-w-0 flex-1 truncate text-left text-small text-ink transition-colors hover:text-primary"
                          onClick={() => setPreviewIdx(open ? null : c.chapterIdx)}
                          title="点开预览正文，不用离开工作台"
                        >
                          <span className="tabular-nums">{formatWords(c.wordCount)}</span> 字
                          <span className="ml-2 text-2xs text-muted">{STATUS_LABEL[c.status] ?? c.status}</span>
                        </button>
                        <span className="hidden shrink-0 text-2xs tabular-nums text-faint sm:inline">{shortTime(c.updatedAt)}</span>
                        <button
                          className="btn-quiet btn-sm shrink-0"
                          onClick={() => setPreviewIdx(open ? null : c.chapterIdx)}
                        >
                          {open ? "收起" : "预览"}
                        </button>
                        <Link
                          href={`/projects/${id}/chapters/${c.chapterIdx}`}
                          className="btn-quiet btn-sm hidden shrink-0 sm:inline-flex"
                        >
                          打开 →
                        </Link>
                      </div>
                      {open && (
                        <div className="pb-3">
                          <ChapterPreview projectId={id} chapterIdx={c.chapterIdx} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          <Panel
            title="全部阶段"
            desc="随时可进入，不再按步骤锁死"
            actions={<span className="text-micro text-faint">共 {stages.length} 个</span>}
            bodyClass="panel-body-tight"
          >
            <div className="grid gap-2 sm:grid-cols-2">
              {stages.map((s) => (
                <Link
                  key={s.id}
                  href={s.href}
                  className="group flex cursor-pointer items-start gap-2.5 rounded-lg bg-surface2 px-3 py-2.5 transition-colors hover:bg-elevated"
                >
                  <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${STAGE_DOT[s.status] ?? STAGE_DOT.ready}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-small text-ink">{s.label}</span>
                      <span className="shrink-0 text-2xs text-faint">{GROUP_LABEL[s.group]}</span>
                    </div>
                    <div className="mt-1 flex items-baseline justify-between gap-2 text-2xs text-muted">
                      <span className="truncate">{s.detail}</span>
                      <span className="shrink-0">{STATUS_LABEL[s.status] ?? s.status}</span>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          </Panel>
        </div>

        {/* ================= 右栏 ================= */}
        <aside className="space-y-5">
          <Panel
            title="封面"
            actions={
              <button className="btn-quiet btn-sm" onClick={makeCover} disabled={coverBusy}>
                {coverBusy ? "绘制中…" : coverVersion ? "换一张" : "生成封面"}
              </button>
            }
            bodyClass="panel-body-tight"
          >
            <div className="relative aspect-[2/3] overflow-hidden rounded-lg bg-gradient-to-br from-primary/25 via-surface to-accent/10">
              {coverVersion ? (
                <img
                  src={`/api/projects/${id}/cover?v=${coverVersion}`}
                  alt={`${project.title} 封面`}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full items-center justify-center">
                  <span className="font-prose text-h1 text-primary-ink/70">{project.title.slice(0, 1)}</span>
                </div>
              )}
              {coverComposition === "typographic" ? (
                <div className="absolute inset-0 flex flex-col justify-between bg-gradient-to-b from-black/35 via-black/5 to-black/60 p-3">
                  <div className="text-2xs uppercase tracking-[0.24em] text-white/65">
                    {[project.genre, "NOVEL"].filter(Boolean).join(" · ")}
                  </div>
                  <div>
                    <div className="font-prose text-h1 leading-[1.25] text-white drop-shadow">{project.title}</div>
                    <div className="mt-2 h-px w-8 bg-white/70" />
                    <div className="mt-1.5 text-2xs tracking-[0.2em] text-white/60">
                      {[project.channel, project.genre].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="absolute inset-x-0 bottom-0 bg-bg/95 px-3 pb-3 pt-2.5">
                  <div className="font-prose text-h2 leading-tight text-white drop-shadow">{project.title}</div>
                  <div className="mt-0.5 text-2xs text-white/70">
                    {[project.channel, project.genre].filter(Boolean).join(" · ")}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-3 space-y-2">
              <div className="flex items-center gap-2">
                <label className="w-8 shrink-0 text-micro text-faint" htmlFor="cover-composition">
                  构图
                </label>
                <select
                  id="cover-composition"
                  className="input min-w-0 flex-1 text-micro"
                  value={coverComposition}
                  onChange={(e) => setCoverComposition(e.target.value)}
                  disabled={coverBusy}
                >
                  <option value="typographic">文字海报（无人物）</option>
                  <option value="scenery">场景封面（无人物）</option>
                  <option value="character">人物封面</option>
                </select>
              </div>
              <div className="flex items-center gap-2">
                <label className="w-8 shrink-0 text-micro text-faint" htmlFor="cover-style">
                  画风
                </label>
                <select
                  id="cover-style"
                  className="input min-w-0 flex-1 text-micro"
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
            </div>

            <p className="mt-2 text-micro leading-relaxed text-faint">
              提示词由小说信息自动生成。生图：
              {coverProvider === "cloudflare" ? "Cloudflare Workers AI" : "Pollinations"} ·{" "}
              <Link href="/settings/image" className="text-primary/80 hover:underline">
                生图设置
              </Link>
            </p>

            {coverPrompt && (
              <details className="mt-1.5 text-micro text-muted">
                <summary className="cursor-pointer text-primary/80">查看自动生成的提示词</summary>
                <p className="mt-1 max-h-32 overflow-auto leading-relaxed">{coverPrompt}</p>
              </details>
            )}

            {coverError && (
              <div className="mt-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-micro text-danger">{coverError}</div>
            )}
          </Panel>

          <Panel title="进度" bodyClass="panel-body-tight">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-micro text-faint">总完成度</span>
              <span className="text-h3 font-semibold tabular-nums text-ink">{completeness}%</span>
            </div>
            <div className="mt-2">
              <ProgressBar value={completeness} />
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Stat label="已写正文" value={writtenCount} unit={`/ ${project.targetChapters} 章`} />
              <Stat label="待写起点" value={`第 ${nextChapterIdx} 章`} />
            </div>
          </Panel>

          <Panel
            title="连续性健康"
            actions={<span className="text-2xs text-faint">10 秒刷新</span>}
            bodyClass="panel-body-tight"
          >
            <div className="grid grid-cols-3 gap-2">
              <Link
                href={`/projects/${id}/chapters`}
                className="flex cursor-pointer flex-col rounded-lg bg-surface2 px-2.5 py-2 transition-colors hover:bg-elevated"
                title="章末结算待处理的章；点进章纲页批量重结算"
              >
                <span className="text-2xs text-faint">结算待处理</span>
                <span
                  className={`mt-1 text-h3 font-semibold tabular-nums ${
                    (health?.settle.unresolved ?? 0) > 0 ? "text-warn" : "text-ink"
                  }`}
                >
                  {health ? health.settle.unresolved : "—"}
                </span>
              </Link>
              <Link
                href={`/projects/${id}/audit`}
                className="flex cursor-pointer flex-col rounded-lg bg-surface2 px-2.5 py-2 transition-colors hover:bg-elevated"
                title="最近一次全书检测的错误数"
              >
                <span className="text-2xs text-faint">检测错误</span>
                <span
                  className={`mt-1 text-h3 font-semibold tabular-nums ${
                    (health?.audit?.errors ?? 0) > 0 ? "text-danger" : "text-ink"
                  }`}
                >
                  {health?.audit ? health.audit.errors : "—"}
                </span>
              </Link>
              <Link
                href={`/projects/${id}/outline`}
                className="flex cursor-pointer flex-col rounded-lg bg-surface2 px-2.5 py-2 transition-colors hover:bg-elevated"
                title="总纲/卷纲/章纲契约校验失败数"
              >
                <span className="text-2xs text-faint">契约错误</span>
                <span
                  className={`mt-1 text-h3 font-semibold tabular-nums ${contractErrors > 0 ? "text-warn" : "text-ink"}`}
                >
                  {health ? contractErrors : "—"}
                </span>
              </Link>
            </div>
            <div className="mt-2.5 flex items-baseline justify-between gap-2 text-micro text-muted">
              <span>
                已对平{" "}
                <span className="tabular-nums text-ink2">
                  {health ? health.settle.clean + health.settle.settled : "—"}
                </span>{" "}
                / <span className="tabular-nums text-ink2">{health?.chapters ?? "—"}</span> 章
              </span>
              <span>
                待审阅 <span className="tabular-nums text-ink2">{health?.needsReview ?? "—"}</span> 章
              </span>
            </div>
            {health?.audit && (
              <div className="mt-1 text-2xs text-faint">
                上次检测 {shortTime(health.audit.at)} · <span className="tabular-nums">{health.audit.errors}</span> 错{" "}
                <span className="tabular-nums">{health.audit.warnings}</span> 警
              </div>
            )}
          </Panel>

          <Panel
            title="字数统计"
            actions={<span className="text-2xs text-faint">5 秒刷新</span>}
            bodyClass="panel-body-tight"
          >
            <div className="flex items-baseline gap-1">
              <span className="text-h1 font-semibold tabular-nums text-ink">{formatWords(stats?.totalWords)}</span>
              <span className="text-2xs text-faint">字</span>
            </div>
            <div className="mt-0.5 text-2xs text-faint">
              目标 <span className="tabular-nums">{formatWords(stats?.targetWords)}</span> 字
              {stats ? ` · 完成 ${wordPct}%` : ""}
            </div>
            <div className="mt-2">
              <ProgressBar value={wordPct} />
            </div>
            <div className="mt-2 flex items-baseline justify-between gap-2 text-2xs text-faint">
              <span>
                已写 <span className="tabular-nums text-ink2">{stats?.writtenChapters ?? writtenCount}</span> 章
              </span>
              <span>
                平均 <span className="tabular-nums text-ink2">{avgWords.toLocaleString("zh-CN")}</span> 字/章
              </span>
            </div>
            {(stats?.volumes.length ?? 0) > 0 && (
              <div className="mt-3 space-y-2 border-t border-line pt-2.5">
                <div className="text-2xs text-faint">分卷字数</div>
                {stats!.volumes.map((v) => (
                  <div key={v.idx}>
                    <div className="flex items-baseline justify-between gap-2 text-2xs">
                      <span className="min-w-0 truncate text-muted">
                        第 {v.idx} 卷 {v.title}
                      </span>
                      <span className="shrink-0 tabular-nums text-ink2">{formatWords(v.words)}</span>
                    </div>
                    <div className="mt-1">
                      <ProgressBar value={Math.round((v.words / maxVolWords) * 100)} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel title="快捷入口" bodyClass="panel-body-tight">
            <div className="space-y-0.5">
              <Link
                href={`/projects/${id}/chapters/${nextChapterIdx}`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                写第 {nextChapterIdx} 章 →
              </Link>
              <Link
                href={`/projects/${id}/chapters`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                排章纲 →
              </Link>
              <Link
                href={`/projects/${id}/outline`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                全书大纲 / 卷纲 →
              </Link>
              <Link
                href={`/projects/${id}/opening`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                开篇方案与黄金三章 →
              </Link>
              <Link
                href={`/projects/new?id=${id}`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                改立项方向 →
              </Link>
            </div>
          </Panel>

          <Panel title="导出" bodyClass="panel-body-tight">
            <p className="mb-2.5 text-micro leading-relaxed text-muted">
              平台上传用 TXT / 分章 ZIP；投稿用 Word；阅读、打印用 PDF。
            </p>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ["txt-platform", "平台整本 TXT"],
                  ["zip", "分章 ZIP"],
                  ["docx", "Word"],
                  ["pdf", "PDF"],
                  ["epub", "EPUB"],
                ] as const
              ).map(([fmt, label]) => (
                <a key={fmt} className="btn-quiet btn-sm" href={`/api/projects/${id}/export?format=${fmt}`} download>
                  {label}
                </a>
              ))}
            </div>
            <p className="mt-2 text-2xs text-faint">PDF 要调本机浏览器排版，点完等几秒。</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {(
                [
                  ["md", "全本 Markdown"],
                  ["txt", "纯文本"],
                  ["skill-bundle", "技能目录"],
                ] as const
              ).map(([fmt, label]) => (
                <button
                  key={fmt}
                  className="btn-quiet btn-sm"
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
              <div className="mt-2 break-all rounded-lg bg-ok/10 px-2.5 py-1.5 font-mono text-2xs text-ok">
                {exportMsg}
              </div>
            )}
          </Panel>
        </aside>
      </div>

      <p className="mt-6 text-micro text-faint">所有阶段都可在左侧直接进入；生成中的任务不会锁住其它页面。</p>
    </main>
  );
}
