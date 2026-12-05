"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChapterPreview } from "./chapter-preview";
import { EmptyState, PageHeader, Panel, ProgressBar } from "@/components/ui/primitives";
import { dialogConfirm } from "@/components/ui/AppDialog.tsx";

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
  const [titleBusy, setTitleBusy] = useState<"clean" | "auto" | "model" | null>(null);
  const [titleMsg, setTitleMsg] = useState<string | null>(null);
  const titleStop = useRef(false);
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

  const retitleAll = useCallback(
    async (mode: "clean" | "auto" | "model") => {
      if (titleBusy !== null) return;
      titleStop.current = false;
      setTitleBusy(mode);
      setTitleMsg("准备中…");
      const cursorKey = `novel-title-cursor:${id}`;
      let cursor = 1;
      if (mode !== "clean") {
        const saved = Number(window.localStorage.getItem(cursorKey) ?? "");
        if (Number.isFinite(saved) && saved > 1) {
          const cont = await dialogConfirm({
            message: `上次改到第 ${saved} 章，继续从那里改？（选「取消」则从头开始）`,
            confirmText: "继续",
          });
          if (cont) {
            cursor = saved;
            setTitleMsg(`从第 ${saved} 章继续…`);
          }
        }
      }
      let renamed = 0;
      let failed = 0;
      try {
        for (;;) {
          if (titleStop.current) {
            setTitleMsg(`已停止：本次改名 ${renamed} 章`);
            break;
          }
          const res = await fetch(`/api/projects/${id}/retitle`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ from: cursor, mode, limit: mode === "clean" ? 400 : 12 }),
          });
          const json = (await res.json()) as {
            ok: boolean;
            data?: {
              renamed: number;
              next: number;
              done: boolean;
              failed?: { chapterIdx: number; error: string }[];
            };
            error?: { message: string };
          };
          if (!json.ok || !json.data) throw new Error(json.error?.message ?? "标题整理失败");
          renamed += json.data.renamed;
          failed += json.data.failed?.length ?? 0;
          cursor = json.data.next;
          window.localStorage.setItem(cursorKey, String(cursor));
          if (json.data.done) {
            window.localStorage.removeItem(cursorKey);
            setTitleMsg(`完成：改名 ${renamed} 章${failed ? `，失败 ${failed} 章（模型超时的章保留了原规则标题）` : ""}`);
            break;
          }
          setTitleMsg(`整理到第 ${cursor - 1} 章 · 已改名 ${renamed} 章${failed ? ` · 失败 ${failed}` : ""}`);
        }
      } catch (err) {
        setTitleMsg((err as Error).message);
      } finally {
        setTitleBusy(null);
        void load();
      }
    },
    [id, load, titleBusy],
  );

  if (!data) {
    return (
      <main>
        <p className="text-small text-muted">{error ?? "加载中…"}</p>
      </main>
    );
  }


  const { project, stages, completeness, next, written, writtenCount, nextChapterIdx } = data;

  /** 一键改标题：有模型用模型、没模型退规则，整本跑完 */
  async function oneClickTitle() {
    if (titleBusy !== null) return;
    const ok = await dialogConfirm({
      message: `会用 AI 给全书 ${writtenCount} 章重新起标题，每批 ${12} 章约 40 秒，中途可以随时停、下次从中断处继续。没有配置模型时会自动改用规则整理。`,
      confirmText: "开始改标题",
    });
    if (ok) await retitleAll("auto");
  }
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
            <button
              className="btn-quiet btn-sm"
              disabled={titleBusy !== null}
              onClick={() => void oneClickTitle()}
              title="整本一次改完：有模型用模型起标题，没模型自动用规则整理，可随时停"
            >
              {titleBusy ? "改标题中…" : "一键改标题"}
            </button>
            <Link href={`/projects/${id}/opening`} className="btn-quiet btn-sm">
              开篇方案
            </Link>
            <Link href={`/projects/${id}/chapters/${nextChapterIdx}`} className="btn-primary">
              继续写第 {nextChapterIdx} 章 →
            </Link>
          </>
        }
      />

      {titleBusy && (
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface px-3 py-2 text-2xs text-muted">
          <span className="min-w-0 flex-1 break-all">{titleMsg ?? "准备中…"}</span>
          <button className="btn-quiet btn-sm shrink-0" onClick={() => (titleStop.current = true)}>
            停止
          </button>
        </div>
      )}
      {!titleBusy && titleMsg && (
        <div className="mt-3 break-all rounded-xl border border-line bg-surface px-3 py-2 text-2xs text-muted">
          {titleMsg}
        </div>
      )}

      {/* ================= 仪表盘首屏：继续写作 ================= */}
      <section className="mt-5">
        <div className="panel relative flex flex-col overflow-hidden p-5">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -right-16 -top-24 h-56 w-56 rounded-full bg-primary/10 blur-3xl"
          />
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="kicker">继续写作</div>
              <h2 className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-display font-semibold tabular-nums text-ink">第 {nextChapterIdx} 章</span>
                <span className="text-small text-muted">
                  正文 {Math.min(writtenCount, project.targetChapters)} / {project.targetChapters} 章 · 全书完成 {completeness}%
                  {writtenCount > project.targetChapters ? ` · 另含 ${writtenCount - project.targetChapters} 章大结局` : ""}
                </span>
              </h2>
              <p className="mt-1.5 text-small text-muted">
                {next ? (
                  <>
                    下一步：<span className="text-ink2">{next.stage.label}</span>
                    <span className="ml-2 text-faint">{next.why}</span>
                  </>
                ) : (
                  "流程已就绪，直接写下一章正文。"
                )}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Link href={`/projects/${id}/chapters/${nextChapterIdx}`} className="btn-primary btn-lg">
                打开编辑器 →
              </Link>
              <Link href={`/projects/${id}/chapters`} className="btn-secondary btn-lg">
                章纲与批量生成
              </Link>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-baseline gap-x-8 gap-y-3 border-t border-line pt-4">
            {(
              [
                ["全书字数", formatWords(stats?.totalWords), "字"],
                ["已写正文", String(Math.min(writtenCount, project.targetChapters)), `/ ${project.targetChapters} 章`],
                ["平均每章", formatWords(avgWords), "字"],
                ["待审阅", String(health?.needsReview ?? "—"), "章"],
              ] as const
            ).map(([label, value, unit]) => (
              <div key={label} className="flex items-baseline gap-1.5">
                <span className="text-2xs text-faint">{label}</span>
                <span className="text-h2 font-semibold tabular-nums text-ink">{value}</span>
                <span className="text-2xs text-faint">{unit}</span>
              </div>
            ))}
          </div>

          <div className="mt-4">
            <div className="mb-1.5 flex items-baseline justify-between text-2xs text-faint">
              <span>字数进度</span>
              <span className="tabular-nums">
                {formatWords(stats?.totalWords)} / {formatWords(stats?.targetWords)} 字 · {wordPct}%
              </span>
            </div>
            <ProgressBar value={wordPct} />
          </div>
        </div>
      </section>

      {/* ================= 全书流程：三条主线 ================= */}
      <Panel
        className="mt-4"
        title="全书流程"
        desc="设定 → 骨架 → 正文，点任一步直接进入；不再按步骤锁死"
        actions={<span className="text-micro text-faint">共 {stages.length} 步</span>}
        bodyClass="panel-body-tight"
      >
        {(
          [
            { key: "setup", label: "设定", hint: "立项 · 总览 · 开篇", groups: ["foundation", "opening"] },
            { key: "spine", label: "骨架", hint: "全书大纲 · 卷纲 · 章纲", groups: ["spine"] },
            { key: "body", label: "正文", hint: "章节正文与交付", groups: ["body"] },
          ] as { key: string; label: string; hint: string; groups: Stage["group"][] }[]
        ).map((track) => {
          const items = stages.filter((s) => track.groups.includes(s.group));
          const done = items.filter((s) => s.status === "done").length;
          const review = items.filter((s) => s.status === "needs_review").length;
          const running = items.filter((s) => s.status === "running").length;
          const pct = items.length > 0 ? Math.round((done / items.length) * 100) : 0;
          return (
            <div key={track.key} className="border-t border-line py-3.5 first:border-t-0 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <div className="flex items-baseline gap-2">
                  <span className="text-small font-medium text-ink">{track.label}</span>
                  <span className="text-2xs text-faint">{track.hint}</span>
                </div>
                <div className="flex items-center gap-2.5 text-2xs">
                  {running > 0 && <span className="text-accent">生成中 {running}</span>}
                  {review > 0 && <span className="text-warn">待审阅 {review}</span>}
                  <span className="tabular-nums text-faint">
                    {done}/{items.length}
                  </span>
                </div>
              </div>
              <div className="mt-2">
                <ProgressBar value={pct} tone={running > 0 ? "accent" : "primary"} />
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {items.map((s) => (
                  <Link
                    key={s.id}
                    href={s.href}
                    title={`${s.detail} · ${STATUS_LABEL[s.status] ?? s.status}`}
                    className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface2 px-2 py-1 text-2xs text-muted transition-colors hover:border-primary/40 hover:bg-elevated hover:text-ink"
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${STAGE_DOT[s.status] ?? STAGE_DOT.ready}`} />
                    <span className="text-ink2">{s.label}</span>
                    <span className="text-faint">{STATUS_LABEL[s.status] ?? s.status}</span>
                  </Link>
                ))}
              </div>
            </div>
          );
        })}
      </Panel>

      {/* ================= 最近正文 + 右栏 ================= */}
      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          <Panel
            title="最近写过的章"
            desc="点字数在原地预览正文"
            actions={
              <Link href={`/projects/${id}/chapters/${nextChapterIdx}`} className="btn-quiet btn-sm">
                写第 {nextChapterIdx} 章 →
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
                        <span className="hidden shrink-0 text-2xs tabular-nums text-faint sm:inline">
                          {shortTime(c.updatedAt)}
                        </span>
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
        </div>

        <aside className="space-y-4">
        <div className="panel flex flex-col p-4">
          <div className="relative mx-auto aspect-[3/4] w-[64%] overflow-hidden rounded-lg bg-gradient-to-br from-primary/25 via-surface to-accent/10">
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
              <div className="absolute inset-0 flex flex-col justify-between bg-gradient-to-b from-black/35 via-black/5 to-black/60 p-2.5">
                <div className="text-2xs uppercase tracking-[0.24em] text-white/65">
                  {[project.genre, "NOVEL"].filter(Boolean).join(" · ")}
                </div>
                <div>
                  <div className="font-prose text-h3 leading-[1.25] text-white drop-shadow">{project.title}</div>
                  <div className="mt-1.5 h-px w-6 bg-white/70" />
                  <div className="mt-1 text-2xs tracking-[0.16em] text-white/60">
                    {[project.channel, project.genre].filter(Boolean).join(" · ")}
                  </div>
                </div>
              </div>
            ) : (
              <div className="absolute inset-x-0 bottom-0 bg-bg/95 px-2.5 pb-2.5 pt-2">
                <div className="font-prose text-small leading-tight text-white drop-shadow">{project.title}</div>
                <div className="mt-0.5 text-2xs text-white/70">
                  {[project.channel, project.genre].filter(Boolean).join(" · ")}
                </div>
              </div>
            )}
          </div>

          <button className="btn-quiet btn-sm mt-2 w-full" onClick={makeCover} disabled={coverBusy}>
            {coverBusy ? "绘制中…" : coverVersion ? "换一张封面" : "生成封面"}
          </button>

          <details className="mt-1.5">
            <summary className="cursor-pointer text-micro text-faint transition-colors hover:text-ink2">
              画风与构图
            </summary>
            <div className="mt-2 space-y-2">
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
              <p className="text-micro leading-relaxed text-faint">
                提示词由小说信息自动生成 ·{" "}
                <Link href="/settings/image" className="text-primary/80 hover:underline">
                  生图设置
                </Link>
              </p>
              {coverPrompt && (
                <details className="text-micro text-muted">
                  <summary className="cursor-pointer text-primary/80">查看提示词</summary>
                  <p className="mt-1 max-h-32 overflow-auto leading-relaxed">{coverPrompt}</p>
                </details>
              )}
            </div>
          </details>

          {coverError && (
            <div className="mt-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-micro text-danger">{coverError}</div>
          )}
        </div>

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
              <details className="mt-2.5 border-t border-line pt-2">
                <summary className="cursor-pointer text-2xs text-faint transition-colors hover:text-ink2">
                  分卷字数（{stats!.volumes.length} 卷）
                </summary>
                <div className="mt-2 space-y-2">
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
              </details>
            )}
          </Panel>

          <Panel title="入口与导出" bodyClass="panel-body-tight">
            <div className="space-y-0.5">
              <Link
                href={`/read/${id}`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                打开阅读器（可手改正文）→
              </Link>
              <Link
                href={`/projects/${id}/mobile`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                手机同步（局域网传书 / 收书）→
              </Link>
              <Link
                href={`/projects/${id}/chapters`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                排章纲 / 批量生成 →
              </Link>
              <Link
                href={`/projects/${id}/outline`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                全书大纲 / 卷纲 →
              </Link>
              <Link
                href={`/projects/${id}/audit`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                全文检测 →
              </Link>
              <Link
                href={`/projects/new?id=${id}`}
                className="flex h-9 items-center rounded-lg px-2.5 text-small text-muted transition-colors hover:bg-elevated hover:text-ink"
              >
                改立项方向 →
              </Link>
            </div>
            <div className="mt-2.5 border-t border-line pt-2.5">
              <p className="text-micro text-faint">平台用 TXT / 分章 ZIP，投稿用 Word，阅读用 PDF / EPUB</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(
                  [
                    ["txt-platform", "平台 TXT"],
                    ["zip", "分章 ZIP"],
                    ["docx", "Word"],
                    ["pdf", "PDF"],
                    ["epub", "EPUB"],
                  ] as const
                ).map(([fmt, label]) => (
                  <a
                    key={fmt}
                    className="btn-quiet btn-sm"
                    href={`/api/projects/${id}/export?format=${fmt}`}
                    download
                  >
                    {label}
                  </a>
                ))}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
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
            </div>
          </Panel>

          <Panel title="标题整理" bodyClass="panel-body-tight">
            <p className="px-2.5 pb-1.5 text-micro leading-relaxed text-faint">
              老书标题是按章纲硬切出来的长句（「林晚策反老周拿到分化令伪造签名的证据，触」），在这里统一改成像样的章名。
              只想一键改完就用第一个；要快、或者要更像真书名，再用下面两个。
            </p>
            <div className="space-y-1">
              <button
                className="btn-primary btn-sm w-full"
                disabled={titleBusy !== null}
                onClick={() => void oneClickTitle()}
                title="整本一次改完：优先让模型按正文起标题，没配模型自动用规则整理，随时可停"
              >
                {titleBusy === "auto" ? "改标题中…" : "一键改标题（推荐）"}
              </button>
              <button
                className="btn-secondary btn-sm w-full"
                disabled={titleBusy !== null}
                onClick={() => void retitleAll("clean")}
                title="不调模型：按章纲与正文截短、去标点、去「第X章」前缀，几百章几秒跑完"
              >
                {titleBusy === "clean" ? "整理中…" : "规则整理标题（快）"}
              </button>
              <button
                className="btn-secondary btn-sm w-full"
                disabled={titleBusy !== null}
                onClick={() => void retitleAll("model")}
                title="每章调一次模型起标题，效果更像真书名；模型没配好会自动退回规则整理"
              >
                {titleBusy === "model" ? "重构中…" : "模型重构标题（慢，更像样）"}
              </button>
              {titleBusy && (
                <button className="btn-ghost btn-sm w-full" onClick={() => (titleStop.current = true)}>
                  停止
                </button>
              )}
            </div>
            {titleMsg && (
              <div className="mt-2 break-all rounded-lg bg-elevated px-2.5 py-1.5 text-2xs text-muted">{titleMsg}</div>
            )}
          </Panel>
        </aside>
      </div>

      <p className="mt-6 text-micro text-faint">所有阶段都可在左侧直接进入；生成中的任务不会锁住其它页面。</p>
    </main>
  );
}
