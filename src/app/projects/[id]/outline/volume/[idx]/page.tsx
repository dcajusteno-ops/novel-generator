"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { EmptyState, PageHeader, Panel } from "@/components/ui/primitives";
import VolumeDetail, { type VolumeDetailData } from "../../volume-detail";

interface BookState {
  logline: string;
  theme: string;
  ending: string;
  acts: { name: string; goal: string; turn: string }[];
  detail?: {
    coreConflict?: string;
    protagonistArc?: string;
    worldStakes?: string;
    emotionalLine?: string;
    taboos?: string[];
  } | null;
  generatedAt: number | null;
}

interface VolumeSkeleton {
  idx: number;
  title: string;
  fromChapter: number;
  toChapter: number;
  goal: string;
  hasDetail: boolean;
  detailStatus: string | null;
}

interface AlignIssue {
  level: string;
  code: string;
  message: string;
}

interface VolumeAlignmentView {
  volumeIdx: number;
  ok: boolean;
  checked: number;
  issues: AlignIssue[];
}

interface PageState {
  book: BookState | null;
  volume: VolumeSkeleton;
  alignment?: VolumeAlignmentView;
  detail: VolumeDetailData | null;
  volumes: VolumeSkeleton[];
  legacy: boolean;
  project: { title: string; targetChapters: number };
}

export default function VolumeOutlinePage() {
  const params = useParams<{ id: string; idx: string }>();
  const id = params.id;
  const volumeIdx = Number(params.idx);
  const [data, setData] = useState<PageState | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<{ level: string; message: string }[]>([]);
  const [priorIssues, setPriorIssues] = useState<string[]>([]);

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/outline/volume/${volumeIdx}`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: PageState; error?: { message: string } };
    if (json.ok && json.data) setData(json.data);
    else setError(json.error?.message ?? "加载失败");
    setLoading(false);
  }, [id, volumeIdx]);

  useEffect(() => {
    void load();
  }, [load]);

  async function generate() {
    if (data?.detail) {
      const ok = await dialogConfirm(`重新生成第 ${volumeIdx} 卷卷纲会覆盖当前内容，确定继续？`);
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    setIssues([]);
    setPriorIssues([]);
    try {
      const res = await fetch(`/api/projects/${id}/outline/volume/${volumeIdx}`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          state: unknown;
          detail: VolumeDetailData | null;
          issues: { level: string; message: string }[];
          priorIssues?: string[];
          alignment?: VolumeAlignmentView;
        };
        error?: { message: string };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "生成失败");
      setIssues(json.data?.issues ?? []);
      setPriorIssues(json.data?.priorIssues ?? []);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const [fixBusy, setFixBusy] = useState(false);
  async function fixIssues() {
    setFixBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/outline/volumes/fix`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ volumeIdx }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          details: { volumeIdx: number; changes: string[] }[];
          notes: { volumeIdx: number; message: string }[];
          remaining: number;
        };
        error?: { message: string };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "修复失败");
      const changes = json.data?.details?.[0]?.changes ?? [];
      const notes = (json.data?.notes ?? []).filter((n) => n.volumeIdx === volumeIdx).map((n) => n.message);
      setIssues([
        ...(changes.length
          ? [{ level: "warn", message: `已自动修复 ${changes.length} 处：${changes.slice(0, 4).join("；")}${changes.length > 4 ? "…" : ""}` }]
          : []),
        ...notes.map((m) => ({ level: "warn", message: `没有自动改动 —— ${m}` })),
        ...(!changes.length && !notes.length
          ? [{ level: "warn", message: "没有可自动修的偏差；转折点与叙事衔接需要重新生成本卷" }]
          : []),
      ]);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setFixBusy(false);
    }
  }

  const vol = data?.volume;
  const prev = data?.volumes.find((v) => v.idx === volumeIdx - 1);
  const next = data?.volumes.find((v) => v.idx === volumeIdx + 1);

  return (
    <>
      <PageHeader
        back={{ href: `/projects/${id}/outline`, label: "全书大纲" }}
        kicker="卷纲 · 单卷"
        title={
          <>
            第 <span className="tabular-nums">{volumeIdx}</span> 卷卷纲
            {vol ? <span className="ml-2 align-middle text-h3 font-normal text-muted">《{vol.title}》</span> : null}
          </>
        }
        desc={
          vol ? (
            <>
              第 <span className="tabular-nums">{vol.fromChapter}</span>–
              <span className="tabular-nums">{vol.toChapter}</span> 章 ·{" "}
              <span className="tabular-nums">{vol.toChapter - vol.fromChapter + 1}</span> 章。卷纲只写这一卷：目标、核心冲突、关键节拍、卷末高潮与代价。
              {data ? (
                <span className="mt-1 block text-2xs text-faint">
                  全书：{data.project.title} · 目标 <span className="tabular-nums">{data.project.targetChapters}</span> 章
                </span>
              ) : null}
            </>
          ) : undefined
        }
        actions={
          <>
            {prev && (
              <Link href={`/projects/${id}/outline/volume/${prev.idx}`} className="btn-quiet btn-sm">
                <span aria-hidden="true">←</span> 第 {prev.idx} 卷
              </Link>
            )}
            {next && (
              <Link href={`/projects/${id}/outline/volume/${next.idx}`} className="btn-quiet btn-sm">
                第 {next.idx} 卷 <span aria-hidden="true">→</span>
              </Link>
            )}
            <button className="btn-primary" onClick={generate} disabled={busy || loading || !vol}>
              {busy ? "生成中…" : data?.detail ? "重新生成本卷卷纲" : "生成本卷卷纲"}
            </button>
          </>
        }
      />

      {error && (
        <div className="mt-5 rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-small text-danger">
          {error}
        </div>
      )}

      {issues.length > 0 && (
        <div className="mt-2 space-y-2">
          {issues.map((i, k) => (
            <div
              key={k}
              className={`rounded-lg border px-4 py-2.5 text-small ${
                i.level === "error" ? "border-danger/40 bg-danger/10 text-danger" : "border-warn/40 bg-warn/10 text-warn"
              }`}
            >
              {i.message}
            </div>
          ))}
        </div>
      )}

      {priorIssues.length > 0 && (
        <div className="mt-2 rounded-lg border border-line bg-surface2 px-4 py-2.5 text-micro text-muted">
          本次重新生成已把 {priorIssues.length} 条已知偏差一并交给模型修：
          {priorIssues.slice(0, 3).map((m) => `「${m}」`).join("")}
          {priorIssues.length > 3 ? "…" : ""}
        </div>
      )}

      {data?.alignment && data.volume && (
        <Panel
          className="mt-5"
          title="与总纲对齐"
          actions={
            <>
              <span
                className={
                  data.alignment.issues.some((i) => i.level === "error")
                    ? "badge-danger"
                    : data.alignment.issues.length > 0
                      ? "badge-warn"
                      : "badge-ok"
                }
              >
                {data.alignment.issues.length === 0
                  ? `✓ 检查了 ${data.alignment.checked} 项，没有偏差`
                  : `${data.alignment.issues.length} 处偏差 · 共检查 ${data.alignment.checked} 项`}
              </span>
              {data.alignment.issues.length > 0 && (
                <button
                  className="btn-secondary btn-sm"
                  onClick={fixIssues}
                  disabled={fixBusy || busy}
                  title="补伏笔操作、对齐卷初数值、补登记总纲点名的支线；转折点与叙事衔接需要重新生成"
                >
                  {fixBusy ? "修复中…" : "一键修复本卷"}
                </button>
              )}
            </>
          }
        >
          {data.alignment.issues.length > 0 ? (
            <ul className="space-y-1">
              {data.alignment.issues.map((i, k) => (
                <li
                  key={`${i.code}-${k}`}
                  className={`text-micro leading-relaxed ${i.level === "error" ? "text-danger" : "text-warn"}`}
                >
                  · {i.message}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-micro text-muted">这一卷的骨架、契约和关键节拍都与全书总纲一致。</p>
          )}
        </Panel>
      )}

      {loading ? (
        <Panel className="mt-5">
          <div className="space-y-2.5">
            <div className="h-4 w-44 animate-pulse rounded bg-elevated" />
            <div className="h-3 w-full animate-pulse rounded bg-elevated" />
            <div className="h-3 w-4/5 animate-pulse rounded bg-elevated" />
            <div className="h-3 w-2/3 animate-pulse rounded bg-elevated" />
          </div>
        </Panel>
      ) : !vol ? (
        <Panel className="mt-5" bodyClass="p-0">
          <EmptyState
            title="没有找到这一卷"
            desc="可能是卷号已变化，回全书大纲看看现在有几卷。"
            action={
              <Link href={`/projects/${id}/outline`} className="btn-secondary btn-sm">
                返回全书大纲
              </Link>
            }
          />
        </Panel>
      ) : (
        <div className="mt-5 space-y-5">
          <Panel title="本卷在全书中的位置">
            <div className="inset p-4">
              <div className="text-2xs text-faint">骨架目标</div>
              <p className="mt-1.5 text-small leading-relaxed text-ink">{vol.goal}</p>
            </div>
            {data?.book?.logline && (
              <p className="prose-body mt-4 border-l-2 border-primary/50 pl-4">{data.book.logline}</p>
            )}
            {data?.book?.acts && data.book.acts.length > 0 && (
              <div className="mt-4 flex flex-wrap gap-1.5">
                {data.book.acts.map((a, i) => (
                  <span key={`${a.name}-${i}`} className="chip">
                    {a.name}：{a.goal}
                  </span>
                ))}
              </div>
            )}
            {data?.book?.detail && (
              <div className="mt-4 grid gap-4 md:grid-cols-2">
                {data.book.detail.coreConflict && (
                  <div className="inset p-4">
                    <div className="text-2xs text-faint">核心冲突</div>
                    <p className="mt-1.5 text-small leading-relaxed text-ink">{data.book.detail.coreConflict}</p>
                  </div>
                )}
                {data.book.detail.protagonistArc && (
                  <div className="inset p-4">
                    <div className="text-2xs text-faint">主角弧</div>
                    <p className="mt-1.5 text-small leading-relaxed text-ink">{data.book.detail.protagonistArc}</p>
                  </div>
                )}
                {data.book.detail.worldStakes && (
                  <div className="inset p-4">
                    <div className="text-2xs text-faint">世界赌注</div>
                    <p className="mt-1.5 text-small leading-relaxed text-ink">{data.book.detail.worldStakes}</p>
                  </div>
                )}
                {data.book.detail.emotionalLine && (
                  <div className="inset p-4">
                    <div className="text-2xs text-faint">情感线</div>
                    <p className="mt-1.5 text-small leading-relaxed text-ink">{data.book.detail.emotionalLine}</p>
                  </div>
                )}
              </div>
            )}
            {data?.legacy && (
              <p className="mt-4 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-small text-warn">
                这是旧版合并大纲的数据。重新生成本卷卷纲后会写入独立的卷纲记录。
              </p>
            )}
          </Panel>

          <Panel
            title={`第 ${volumeIdx} 卷卷纲`}
            actions={
              data?.detail ? (
                <span
                  className={
                    data.detail.status === "legacy"
                      ? "badge-muted"
                      : data.detail.status === "needs_review"
                        ? "badge-warn"
                        : "badge-ok"
                  }
                >
                  {data.detail.status === "legacy"
                    ? "旧版数据"
                    : data.detail.status === "needs_review"
                      ? "待审阅"
                      : data.detail.status === "done"
                        ? "已完成"
                        : data.detail.generatedAt
                          ? `生成于 ${new Date(data.detail.generatedAt).toLocaleString("zh-CN")}`
                          : "已生成"}
                </span>
              ) : undefined
            }
          >
            {data?.detail ? (
              <VolumeDetail detail={data.detail} />
            ) : (
              <div className="rounded-lg border border-dashed border-lineStrong bg-surface/40 px-6 py-12 text-center">
                <p className="text-h3 font-medium text-ink">这一卷还没有卷纲</p>
                <p className="mx-auto mt-2 max-w-md text-small text-muted">
                  点右上角「生成本卷卷纲」。它只写这一卷，不会重写全书大纲。
                </p>
              </div>
            )}
          </Panel>

          <div className="inset flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
            <span className="text-small text-muted">
              {next ? `下一卷：第 ${next.idx} 卷《${next.title}》` : "这是最后一卷"}
            </span>
            <div className="flex items-center gap-2">
              <Link href={`/projects/${id}/outline`} className="btn-quiet btn-sm">
                返回全书大纲
              </Link>
              {next ? (
                <Link href={`/projects/${id}/outline/volume/${next.idx}`} className="btn-secondary btn-sm">
                  去下一卷 <span aria-hidden="true">→</span>
                </Link>
              ) : (
                <Link href={`/projects/${id}/chapters`} className="btn-secondary btn-sm">
                  去排章纲 <span aria-hidden="true">→</span>
                </Link>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
