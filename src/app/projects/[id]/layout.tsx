"use client";

import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

interface Stage {
  id: string;
  label: string;
  href: string;
  status: string;
  detail: string;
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
  writtenCount?: number;
  nextChapterIdx?: number;
}

interface NavItem {
  id: string;
  label: string;
  href: string;
  hint?: string;
}

interface ProjectStats {
  totalWords: number;
  writtenChapters: number;
  targetWords: number;
  wordGoal?: number;
}

interface ActiveJob {
  id: string;
  stage: string;
  scopeKey?: string;
  status: string;
  progress: { message?: string; current?: number; done?: number; total?: number; target?: number };
  updatedAt?: number;
}

const JOB_LABEL: Record<string, string> = {
  "chapter.outline": "章纲",
  chapter: "正文",
  "chapter.write": "正文",
  "opening.draft": "黄金三章",
  autopilot: "自动巡航",
  audit: "全文检测",
  "audit.fix": "一键修复",
  "ledger.extract": "数值台账",
  "knowledge.extract": "知识库",
  extra: "番外",
  volume: "卷纲",
  "volume.batch": "卷纲",
  quick: "一键开书",
};

function formatWords(n: number | undefined): string {
  return (n ?? 0).toLocaleString("zh-CN");
}

const DOT: Record<string, string> = {
  done: "bg-ok",
  needs_review: "bg-warn",
  running: "bg-accent animate-pulse",
  stale: "bg-warn/70",
  ready: "bg-faint/60",
  locked: "bg-faint/30",
};

const PHASE_LABEL: Record<string, string> = {
  setup: "立项",
  overview: "设定",
  opening: "开篇",
  spine: "骨架",
  body: "正文",
};

export default function ProjectWorkspaceLayout({ children }: { children: React.ReactNode }) {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const pathname = usePathname();
  const router = useRouter();
  const [data, setData] = useState<HubData | null>(null);
  const [hash, setHash] = useState("");
  const [stats, setStats] = useState<ProjectStats | null>(null);
  const [activeJobs, setActiveJobs] = useState<ActiveJob[]>([]);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${id}/hub`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: HubData };
      if (json.ok && json.data) setData(json.data);
    } catch {
      /* 侧栏加载失败不阻塞正文 */
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // 全书字数：5 秒轮询一次，生成过程中也能实时看到增长
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(`/api/projects/${id}/stats`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: ProjectStats };
        if (alive && json.ok && json.data) setStats(json.data);
      } catch {
        /* 字数统计失败不阻塞写作 */
      }
    };
    void tick();
    const timer = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);

  // 后台任务：任何页面都能看到生成进度，切页/换标签不中断
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { active: ActiveJob[]; recent: ActiveJob[] };
        };
        if (!alive || !json.ok || !json.data) return;
        // 进程热重载后内存任务表会清空，但数据库里的 running 行 + 心跳仍然有效
        const fresh = (t: ActiveJob) =>
          (t.status === "running" || t.status === "queued") &&
          (!t.updatedAt || Date.now() - t.updatedAt < 120_000);
        const merged = [...json.data.active, ...json.data.recent.filter(fresh)];
        const seen = new Set<string>();
        setActiveJobs(merged.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true))));
      } catch {
        /* 忽略 */
      }
    };
    void tick();
    const timer = setInterval(tick, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);

  useEffect(() => {
    const sync = () => setHash(window.location.hash);
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [pathname]);

  const nextIdx = data?.nextChapterIdx ?? 1;
  // 正在看某一章时，侧栏提示显示当前章号；否则显示「下一个该写的章」（第一个没正文的章）
  const viewingIdx = /\/chapters\/(\d+)/.exec(pathname)?.[1];
  const groups: { title: string; items: NavItem[] }[] = [
    { title: "", items: [{ id: "workbench", label: "工作台", href: `/projects/${id}` }] },
    {
      title: "设定与大纲",
      items: [
        { id: "brief", label: "立项方向", href: `/projects/new?id=${id}` },
        { id: "overview", label: "总览设定", href: `/projects/${id}/overview` },
        { id: "opening", label: "开篇方案", href: `/projects/${id}/opening`, hint: "黄金三章" },
        { id: "outline", label: "全书大纲", href: `/projects/${id}/outline` },
        { id: "volume", label: "卷纲", href: `/projects/${id}/outline#volumes` },
        { id: "chapter.outline", label: "章纲", href: `/projects/${id}/chapters` },
      ],
    },
    {
      title: "正文",
      items: [
        {
          id: "chapter",
          label: "写作台",
          href: `/projects/${id}/chapters/${nextIdx}`,
          hint: viewingIdx ? `第 ${viewingIdx} 章` : `第 ${nextIdx} 章`,
        },
        { id: "extras", label: "番外", href: `/projects/${id}/extras` },
        { id: "reader", label: "阅读模式", href: `/read/${id}`, hint: "沉浸" },
      ],
    },
    {
      title: "资料",
      items: [
        { id: "knowledge", label: "小说知识库", href: `/projects/${id}/knowledge` },
        { id: "craft", label: "写作知识库", href: "/knowledge", hint: "全局" },
        { id: "mobile", label: "手机同步", href: `/projects/${id}/mobile`, hint: "局域网" },
      ],
    },
    {
      title: "质检",
      items: [
        { id: "audit", label: "全文检测", href: `/projects/${id}/audit` },
        { id: "ledger", label: "数值台账", href: `/projects/${id}/ledger` },
      ],
    },
  ];

  function statusOf(stageId: string): string {
    if (!data) return "ready";
    if (stageId === "opening") {
      const a = data.stages.find((s) => s.id === "opening.plan")?.status;
      const b = data.stages.find((s) => s.id === "opening.draft")?.status;
      if (b === "done") return "done";
      if (a === "done") return "needs_review";
      return a ?? "ready";
    }
    if (stageId === "volume") return data.stages.find((s) => s.id === "volume")?.status ?? "ready";
    return data.stages.find((s) => s.id === stageId)?.status ?? "ready";
  }

  function detailOf(stageId: string): string {
    const hit = data?.stages.find((s) => s.id === stageId);
    return hit?.detail ?? "";
  }

  function isActive(item: NavItem): boolean {
    const base = item.href.split("#")[0];
    if (item.id === "chapter") return /\/chapters\/\d+$/.test(pathname);
    if (item.id === "chapter.outline") return pathname === base;
    if (item.id === "volume") {
      return (pathname === base && hash === "#volumes") || pathname.startsWith(`${base}/volume/`);
    }
    if (item.id === "outline") {
      return pathname === base && hash !== "#volumes";
    }
    return pathname === base;
  }

  const completeness = data?.completeness ?? 0;
  // 顶部悬浮条显示的「当前在哪一节」
  const currentSection = groups.flatMap((g) => g.items).find((item) => isActive(item))?.label ?? "工作台";

  return (
    <div className="flex min-h-screen">
      {/* ================= 侧栏 ================= */}
      <aside className="sticky top-0 hidden h-screen w-[256px] shrink-0 flex-col border-r border-line bg-surface/60 lg:flex">
        <div className="border-b border-line px-4 pb-4 pt-4">
          <Link
            href="/"
            className="inline-flex items-center gap-1 text-micro text-faint transition-colors hover:text-ink"
          >
            <span aria-hidden="true">←</span> 作品列表
          </Link>
          <h1 className="mt-3 truncate text-h3 font-semibold text-ink" title={data?.project.title}>
            {data?.project.title ?? "加载中…"}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-faint">
            {data?.project.phase && (
              <span className="badge-muted">{PHASE_LABEL[data.project.phase] ?? data.project.phase}</span>
            )}
            <span className="truncate">
              {data ? [data.project.channel, data.project.genre].filter(Boolean).join(" · ") : ""}
            </span>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-3">
          {groups.map((g, gi) => (
            <div key={g.title || `g${gi}`} className={gi ? "mt-5" : ""}>
              {g.title && (
                <div className="mb-1.5 px-2 text-2xs font-semibold uppercase tracking-[0.16em] text-faint">
                  {g.title}
                </div>
              )}
              <div className="space-y-0.5">
                {g.items.map((item) => {
                  const active = isActive(item);
                  const st = statusOf(item.id);
                  return (
                    <Link
                      key={item.id + item.href}
                      href={item.href}
                      title={detailOf(item.id) || undefined}
                      className={`group relative flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-small transition-colors ${
                        active
                          ? "bg-primary/10 text-ink"
                          : "text-muted hover:bg-elevated/70 hover:text-ink"
                      }`}
                    >
                      {active && (
                        <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" aria-hidden="true" />
                      )}
                      <span className={`dot ${DOT[st] ?? DOT.ready}`} />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {item.hint && <span className="shrink-0 text-2xs text-faint">{item.hint}</span>}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* 正在跑的任务 */}
        {activeJobs.length > 0 && (
          <div className="space-y-1.5 border-t border-line px-3 py-3">
            {activeJobs.map((j) => {
              // 自动巡航按「目标第 N 章」显示；旧任务没有 target 字段时从 scopeKey 恢复
              const parsedTarget = Number((j.scopeKey ?? "").split("-")[0]);
              const target =
                j.stage === "autopilot"
                  ? (j.progress.target ?? (Number.isFinite(parsedTarget) ? parsedTarget : 0))
                  : (j.progress.total ?? 0);
              const done = j.stage === "autopilot" ? (j.progress.current ?? 0) : (j.progress.done ?? 0);
              const pct = target > 0 ? Math.min(100, Math.round((done / target) * 100)) : 0;
              return (
                <Link
                  key={j.id}
                  href={
                    j.stage === "chapter"
                      ? `/projects/${id}/chapters/${j.progress.current ?? nextIdx}`
                      : j.stage === "chapter.write"
                        ? `/projects/${id}/chapters/${j.scopeKey ?? nextIdx}`
                        : j.stage === "ledger.extract"
                          ? `/projects/${id}/ledger`
                          : j.stage === "knowledge.extract"
                            ? `/projects/${id}/knowledge`
                            : `/projects/${id}/chapters`
                  }
                  className="block rounded-lg border border-accent/25 bg-accent/[0.07] px-2.5 py-2 transition-colors hover:border-accent/50"
                >
                  <div className="flex items-center gap-1.5 text-2xs text-accent">
                    <span className="dot animate-pulse bg-accent" />
                    <span className="truncate">{JOB_LABEL[j.stage] ?? j.stage}生成中</span>
                    {target > 0 && (
                      <span className="ml-auto shrink-0 tabular-nums text-accent/70">
                        {done}/{target}
                        {j.stage === "autopilot" ? " 章" : ""}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 truncate text-2xs text-muted">{j.progress.message ?? "任务运行中，切页不会中断"}</div>
                  {target > 0 && (
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-elevated">
                      <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </Link>
              );
            })}
          </div>
        )}

        {/* 全书进度 */}
        <div className="border-t border-line px-4 py-4">
          <div className="mb-1.5 flex items-baseline justify-between">
            <span className="text-micro text-faint">全书进度</span>
            <span className="text-h3 font-semibold tabular-nums text-ink">{completeness}%</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-elevated">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-300"
              style={{ width: `${completeness}%` }}
            />
          </div>
          <div className="mt-2.5 flex items-center justify-between text-2xs text-faint">
            <span>
              <span className="tabular-nums text-ink2">{formatWords(stats?.totalWords)}</span> 字
            </span>
            <span>
              正文{" "}
              <span className="tabular-nums text-ink2">{stats?.writtenChapters ?? data?.writtenCount ?? 0}</span> /{" "}
              {data?.project.targetChapters ?? 0} 章
            </span>
          </div>
          {data?.next && (
            <button className="btn-primary btn-sm mt-3 w-full" onClick={() => router.push(data.next!.stage.href)}>
              下一步 · {data.next.stage.label}
            </button>
          )}
        </div>
      </aside>

      {/* ================= 内容区 ================= */}
      <div className="min-w-0 flex-1">
        {/* 移动端顶栏 */}
        <div className="sticky top-0 z-20 border-b border-line bg-bg/90 px-4 py-2.5 backdrop-blur-md lg:hidden">
          <div className="flex items-center justify-between gap-3">
            <Link href="/" className="shrink-0 text-micro text-faint">
              ← 作品
            </Link>
            <span className="min-w-0 flex-1 truncate text-small font-medium text-ink">{data?.project.title ?? ""}</span>
            <span className="shrink-0 text-2xs text-faint">
              {activeJobs.length > 0
                ? `${JOB_LABEL[activeJobs[0].stage] ?? "任务"}生成中`
                : `${completeness}%`}
            </span>
          </div>
          <div className="mt-2 flex gap-1.5 overflow-x-auto pb-0.5">
            {groups.flatMap((g) => g.items).map((item) => {
              const active = isActive(item);
              return (
                <Link
                  key={`m-${item.id}`}
                  href={item.href}
                  className={`shrink-0 rounded-full border px-2.5 py-1 text-2xs transition-colors ${
                    active
                      ? "border-primary/50 bg-primary/10 text-ink"
                      : "border-line bg-surface2 text-muted hover:text-ink"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </div>
        </div>

        {/* 桌面端：滚动时保留的关键信息条 */}
        <div className="sticky top-0 z-10 hidden h-11 items-center gap-4 border-b border-line bg-bg/85 px-6 backdrop-blur-md lg:flex xl:px-8">
          <span className="truncate text-micro font-medium text-ink2">{currentSection}</span>
          <span className="hidden truncate text-2xs text-faint xl:inline">/ {data?.project.title ?? ""}</span>
          <span className="h-3 w-px bg-line" aria-hidden="true" />
          <span className="text-2xs text-faint">
            <span className="tabular-nums text-ink2">{formatWords(stats?.totalWords)}</span> 字
          </span>
          <span className="text-2xs text-faint">
            正文 <span className="tabular-nums text-ink2">{stats?.writtenChapters ?? 0}</span> 章
          </span>
          {activeJobs.length > 0 ? (
            <span className="ml-auto flex items-center gap-1.5 text-2xs text-accent">
              <span className="dot animate-pulse bg-accent" />
              {JOB_LABEL[activeJobs[0].stage] ?? "任务"}生成中
            </span>
          ) : (
            <span className="ml-auto text-2xs text-faint">{completeness}% 完成</span>
          )}
        </div>

        <div className="mx-auto w-full max-w-workspace px-6 pb-16 pt-6 xl:px-8">{children}</div>
      </div>
    </div>
  );
}
