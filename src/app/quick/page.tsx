"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { GENRE_FAMILIES } from "@/core/craft/genres.ts";

import { PageHeader, Panel, ProgressBar } from "@/components/ui/primitives";

/**
 * 一键开书（傻瓜模式）：
 * 只问 4 件事——频道、题材、一句话点子、先写几章，其余交给后台流水线。
 */

interface JobProgress {
  message?: string;
  current?: number;
  total?: number;
  done?: number;
  chars?: number;
  words?: number;
  wordTarget?: number;
  liveText?: string;
}

interface JobView {
  id: string;
  stage: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  progress: JobProgress;
  error?: { message: string };
}

interface StartResult {
  projectId: string;
  taskId: string;
}

const STEPS = [
  "建项目 + 立项",
  "生成 13 块总览",
  "提交设定",
  "全书大纲与分卷",
  "拆章纲",
  "写正文",
];

async function readApi<T>(res: Response): Promise<T> {
  const body = (await res.json()) as { ok: boolean; data?: T; error?: { message?: string } };
  if (!body.ok || !body.data) throw new Error(body.error?.message ?? "请求失败");
  return body.data;
}

export default function QuickPage() {
  const [channel, setChannel] = useState<"男频" | "女频">("女频");
  const [genre, setGenre] = useState("快穿");
  const [idea, setIdea] = useState("");
  const [chapters, setChapters] = useState(3);
  const [targetChapters, setTargetChapters] = useState(8);
  const [chapterWords, setChapterWords] = useState(2200);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [start, setStart] = useState<StartResult | null>(null);
  const [job, setJob] = useState<JobView | null>(null);
  const [title, setTitle] = useState("");
  const [written, setWritten] = useState(0);
  const [words, setWords] = useState(0);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const families = GENRE_FAMILIES.filter((f) => f.channel === channel);
  useEffect(() => {
    if (!families.some((f) => f.family === genre)) setGenre(families[0]?.family ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel]);

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  async function poll(projectId: string) {
    try {
      const data = await readApi<{ active: JobView[]; recent: JobView[] }>(
        await fetch(`/api/projects/${projectId}/tasks`, { cache: "no-store" }),
      );
      const all = [...data.active, ...data.recent];
      const current = all.find((j) => j.stage === "quick") ?? null;
      setJob(current);
      if (current && (current.status === "done" || current.status === "failed" || current.status === "cancelled")) {
        if (pollRef.current) {
          clearInterval(pollRef.current);
          pollRef.current = null;
        }
        setBusy(false);
        if (current.status === "failed") setError(current.error?.message ?? "生成失败");
        if (current.status === "done") {
          try {
            const hub = await readApi<{
              project: { title: string };
              writtenCount: number;
            }>(await fetch(`/api/projects/${projectId}/hub`, { cache: "no-store" }));
            setTitle(hub.project.title);
            setWritten(hub.writtenCount);
            const stats = await readApi<{ totalWords: number }>(
              await fetch(`/api/projects/${projectId}/stats`, { cache: "no-store" }),
            ).catch(() => ({ totalWords: 0 }));
            setWords(stats.totalWords ?? 0);
          } catch {
            /* 展示用，失败不影响 */
          }
        }
      }
    } catch {
      /* 轮询失败下轮再试 */
    }
  }

  async function startBook() {
    setError("");
    setBusy(true);
    setJob(null);
    setTitle("");
    try {
      const data = await readApi<StartResult>(
        await fetch("/api/quick", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ channel, genre, idea, chapters, targetChapters, chapterWords }),
        }),
      );
      setStart(data);
      await poll(data.projectId);
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = setInterval(() => void poll(data.projectId), 2500);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  async function stop() {
    if (!start) return;
    try {
      await fetch(`/api/quick?projectId=${start.projectId}`, { method: "DELETE" });
    } catch {
      /* ignore */
    }
  }

  const step = job?.progress.current ?? 0;
  const done = job?.status === "done";
  const failed = job?.status === "failed";
  const stopped = job?.status === "cancelled";
  const chapterPct =
    job?.progress.done != null && job?.progress.total
      ? Math.round((job.progress.done / job.progress.total) * 100)
      : 0;

  return (
    <div className="page py-10 sm:py-14">
      <PageHeader
        kicker="ONE-CLICK NOVEL"
        title="一键开书"
        desc="说四件事，剩下的它自己写完：选频道、选题材、写一句点子、决定先写几章。它会自己立项、写总览、排大纲、拆章纲，然后一章一章把正文写出来。"
        actions={
          <Link href="/" className="btn-quiet btn-sm">
            ← 回书架
          </Link>
        }
      />

      <div className="mt-8 grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Panel title="开书设置">
          <div className="space-y-6">
            <div>
              <span className="label">1 · 频道</span>
              <div className="mt-2 inline-flex gap-1 rounded-lg border border-line bg-surface2 p-1">
                {(["女频", "男频"] as const).map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setChannel(c)}
                    className={`cursor-pointer rounded-md px-4 py-1.5 text-small transition-colors ${
                      channel === c
                        ? "bg-primary text-primary-ink"
                        : "text-muted hover:bg-elevated hover:text-ink"
                    }`}
                  >
                    {c}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <span className="label">2 · 题材</span>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {families.map((f) => (
                  <button
                    key={f.family}
                    type="button"
                    onClick={() => setGenre(f.family)}
                    className={`cursor-pointer rounded-full border px-3.5 py-1 text-small transition-colors ${
                      genre === f.family
                        ? "border-primary/50 bg-primary/10 text-primary"
                        : "border-line text-muted hover:border-lineStrong hover:text-ink2"
                    }`}
                  >
                    {f.family}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="label" htmlFor="quick-idea">
                3 · 一句话点子
                <span className="ml-2 text-micro font-normal text-faint">可以不写，留空让它自己想</span>
              </label>
              <textarea
                id="quick-idea"
                value={idea}
                onChange={(e) => setIdea(e.target.value)}
                rows={2}
                maxLength={300}
                placeholder="例：被逐出宗门的外门弟子，捡到一本只记仇不记恩的生死簿。"
                className="input mt-2 resize-none"
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <span className="label">4 · 先写几章正文</span>
                <div className="mt-2 flex gap-1.5">
                  {[1, 3, 5].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => setChapters(n)}
                      className={`flex-1 cursor-pointer rounded-lg border py-1.5 text-small transition-colors ${
                        chapters === n
                          ? "border-primary/50 bg-primary/10 text-primary"
                          : "border-line text-muted hover:border-lineStrong hover:text-ink2"
                      }`}
                    >
                      {n} 章
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="label" htmlFor="quick-target">
                  全书规划章数
                </label>
                <input
                  id="quick-target"
                  type="number"
                  min={4}
                  max={500}
                  value={targetChapters}
                  onChange={(e) => setTargetChapters(Number(e.target.value))}
                  className="input mt-2"
                />
              </div>
              <div>
                <label className="label" htmlFor="quick-words">
                  每章字数
                </label>
                <input
                  id="quick-words"
                  type="number"
                  min={1200}
                  max={4000}
                  step={100}
                  value={chapterWords}
                  onChange={(e) => setChapterWords(Number(e.target.value))}
                  className="input mt-2"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-5">
              <button type="button" onClick={() => void startBook()} disabled={busy} className="btn-primary btn-lg">
                {busy ? "正在写，请稍等…" : "一键开书"}
              </button>
              {busy && (
                <button type="button" onClick={() => void stop()} className="btn-secondary">
                  停下来
                </button>
              )}
              <span className="text-micro text-faint">全程自动：立项 → 总览 → 设定 → 大纲 → 章纲 → 正文</span>
            </div>

            {error && (
              <div className="rounded-lg border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-small leading-relaxed text-danger">
                <div>{error}</div>
                {/less than or equal to|Array must contain at most|must be less than/i.test(error) && (
                  <div className="mt-1.5 text-micro text-muted">
                    这是「大纲结构上限」类的报错：模型给出的卷数/卷号超过了模板限制。已支持到 120 卷（1800 章；单次规划最多 60
                    卷）；如果是老版本报错，点「打开项目」进「全书大纲」重试即可继续，不用重新开书。
                  </div>
                )}
              </div>
            )}
          </div>
        </Panel>

        <div className="space-y-5 lg:sticky lg:top-20 lg:self-start">
          <Panel
            title={done ? "写完了" : failed ? "中途失败" : stopped ? "已停止" : busy || job ? "正在写" : "流水线"}
            desc={!busy && !job ? "点「一键开书」后这里会显示进度。" : undefined}
          >
            {job?.progress.done != null && job?.progress.total ? (
              <div className="mb-4">
                <div className="mb-1.5 flex items-center justify-between text-micro">
                  <span className="text-muted">正文进度</span>
                  <span className="tabular-nums text-ink2">
                    第 {job.progress.done}/{job.progress.total} 章
                  </span>
                </div>
                <ProgressBar value={chapterPct} />
              </div>
            ) : null}

            <ol className="space-y-2.5">
              {STEPS.map((label, i) => {
                const idx = i + 1;
                const active = !done && !failed && !stopped && step === idx;
                const finished = done || step > idx;
                return (
                  <li key={label} className="flex items-center gap-3 text-small">
                    <span
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-micro ${
                        finished
                          ? "border-ok/50 text-ok"
                          : active
                            ? "border-primary/60 text-primary"
                            : "border-line text-faint"
                      }`}
                    >
                      {finished ? "✓" : idx}
                    </span>
                    <span className={finished ? "text-muted" : active ? "text-ink" : "text-faint"}>{label}</span>
                    {active && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />}
                  </li>
                );
              })}
            </ol>

            {job?.progress.message && !done && (
              <div className="mt-4 truncate border-t border-line pt-3 text-micro text-muted">{job.progress.message}</div>
            )}

            {job?.progress.liveText && !done && (
              <pre className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface2 p-3.5 font-prose text-small leading-[1.9] text-ink2">
                {job.progress.liveText.slice(-800)}
              </pre>
            )}

            {done && (
              <div className="mt-4 rounded-lg border border-ok/30 bg-ok/10 p-4">
                <div className="text-small text-ink">
                  《{title || "新书"}》已写好 {written} 章
                </div>
                <div className="mt-1 text-micro text-muted">
                  共 {words ? words.toLocaleString("zh-CN") : "—"} 字。可以点「打开项目」继续写，或回书架看看。
                </div>
                <div className="mt-3 flex gap-2">
                  {start && (
                    <Link href={`/projects/${start.projectId}`} className="btn-primary btn-sm">
                      打开项目 →
                    </Link>
                  )}
                  <Link href="/" className="btn-quiet btn-sm">
                    回书架
                  </Link>
                </div>
              </div>
            )}
          </Panel>

          {start && (
            <Panel>
              <div className="text-micro text-faint">当前任务</div>
              <a
                href={`/projects/${start.projectId}`}
                className="mt-1 inline-block text-small text-primary transition-colors hover:text-primary-hover"
              >
                打开项目 →
              </a>
              <p className="mt-2 text-micro leading-relaxed text-faint">
                离开这个页面不会中断生成，回到项目里能看到实时进度。
              </p>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
