"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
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
    <main className="mx-auto max-w-5xl px-6 py-8">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-2xs text-muted">
            <Link href={`/projects/${id}`} className="hover:text-ink">
              ← 工作台
            </Link>
            <span>/</span>
            <Link href={`/projects/${id}/outline`} className="hover:text-ink">
              全书大纲
            </Link>
          </div>
          <h1 className="mt-2 font-ui text-xl font-semibold">
            第 {volumeIdx} 卷卷纲
            {vol && <span className="ml-2 text-sm font-normal text-muted">《{vol.title}》</span>}
          </h1>
          {vol && (
            <p className="mt-1 text-xs text-muted">
              第 {vol.fromChapter}–{vol.toChapter} 章 · {vol.toChapter - vol.fromChapter + 1} 章。
              卷纲只写这一卷：目标、核心冲突、关键节拍、卷末高潮与代价。
            </p>
          )}
          {data && (
            <p className="mt-1 text-2xs text-muted/60">
              全书：{data.project.title} · 目标 {data.project.targetChapters} 章
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {prev && (
            <Link href={`/projects/${id}/outline/volume/${prev.idx}`} className="btn-quiet text-2xs">
              ← 第 {prev.idx} 卷
            </Link>
          )}
          {next && (
            <Link href={`/projects/${id}/outline/volume/${next.idx}`} className="btn-quiet text-2xs">
              第 {next.idx} 卷 →
            </Link>
          )}
          <button className="btn-primary" onClick={generate} disabled={busy || loading || !vol}>
            {busy ? "生成中…" : data?.detail ? "重新生成本卷卷纲" : "生成本卷卷纲"}
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}
      {issues.map((i, k) => (
        <div
          key={k}
          className={`mb-2 rounded-lg px-3 py-2 text-xs ${
            i.level === "error"
              ? "border border-danger/40 bg-danger/10 text-danger"
              : "border border-warn/40 bg-warn/10 text-warn"
          }`}
        >
          {i.message}
        </div>
      ))}

      {priorIssues.length > 0 && (
        <section className="mb-4 rounded-lg border border-line bg-elevated px-4 py-2 text-2xs text-muted">
          本次重新生成已把 {priorIssues.length} 条已知偏差一并交给模型修：
          {priorIssues.slice(0, 3).map((m) => `「${m}」`).join("")}
          {priorIssues.length > 3 ? "…" : ""}
        </section>
      )}

      {data?.alignment && data.volume && (
        <section
          className={`mb-4 rounded-lg border px-4 py-3 ${
            data.alignment.issues.some((i) => i.level === "error")
              ? "border-danger/40 bg-danger/10"
              : data.alignment.issues.length > 0
                ? "border-warn/40 bg-warn/10"
                : "border-ok/40 bg-ok/10"
          }`}
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xs font-medium text-muted">与总纲对齐</h2>
            <span className="text-2xs text-muted/70">
              {data.alignment.issues.length === 0
                ? `✓ 检查了 ${data.alignment.checked} 项，没有偏差`
                : `${data.alignment.issues.length} 处偏差 · 共检查 ${data.alignment.checked} 项`}
            </span>
            {data.alignment.issues.length > 0 && (
              <button
                className="btn-ghost ml-auto text-2xs"
                onClick={fixIssues}
                disabled={fixBusy || busy}
                title="补伏笔操作、对齐卷初数值、补登记总纲点名的支线；转折点与叙事衔接需要重新生成"
              >
                {fixBusy ? "修复中…" : "一键修复本卷"}
              </button>
            )}
          </div>
          {data.alignment.issues.length > 0 && (
            <ul className="mt-2 space-y-1">
              {data.alignment.issues.map((i, k) => (
                <li
                  key={`${i.code}-${k}`}
                  className={`text-2xs leading-relaxed ${i.level === "error" ? "text-danger" : "text-warn"}`}
                >
                  · {i.message}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {loading ? (
        <div className="card px-6 py-20 text-center text-sm text-muted">加载中…</div>
      ) : !vol ? (
        <div className="card px-6 py-20 text-center">
          <p className="text-sm text-muted">没有找到这一卷</p>
          <Link href={`/projects/${id}/outline`} className="btn-ghost mt-3 text-2xs">
            返回全书大纲
          </Link>
        </div>
      ) : (
        <>
          <section className="card mb-4 p-4">
            <h2 className="text-xs font-medium text-muted">本卷在全书中的位置</h2>
            <p className="mt-2 text-xs leading-relaxed text-ink">
              骨架目标：<span className="text-muted">{vol.goal}</span>
            </p>
            {data?.book?.logline && (
              <p className="mt-2 border-l-2 border-primary/50 pl-2 text-2xs leading-relaxed text-muted">
                全书一句话：{data.book.logline}
              </p>
            )}
            {data?.book?.acts && data.book.acts.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2 text-2xs text-muted/70">
                {data.book.acts.map((a, i) => (
                  <span key={`${a.name}-${i}`} className="rounded bg-[#2a2130] px-1.5 py-0.5">
                    {a.name}：{a.goal}
                  </span>
                ))}
              </div>
            )}
            {data?.book?.detail && (
              <div className="mt-2 grid gap-2 text-2xs sm:grid-cols-2">
                {data.book.detail.coreConflict && (
                  <div className="rounded border border-line bg-[#1b1520] p-2 leading-relaxed text-muted">
                    <span className="text-ink">核心冲突：</span>
                    {data.book.detail.coreConflict}
                  </div>
                )}
                {data.book.detail.protagonistArc && (
                  <div className="rounded border border-line bg-[#1b1520] p-2 leading-relaxed text-muted">
                    <span className="text-ink">主角弧：</span>
                    {data.book.detail.protagonistArc}
                  </div>
                )}
                {data.book.detail.worldStakes && (
                  <div className="rounded border border-line bg-[#1b1520] p-2 leading-relaxed text-muted">
                    <span className="text-ink">世界赌注：</span>
                    {data.book.detail.worldStakes}
                  </div>
                )}
                {data.book.detail.emotionalLine && (
                  <div className="rounded border border-line bg-[#1b1520] p-2 leading-relaxed text-muted">
                    <span className="text-ink">情感线：</span>
                    {data.book.detail.emotionalLine}
                  </div>
                )}
              </div>
            )}
            {data?.legacy && (
              <p className="mt-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-2xs text-warn">
                这是旧版合并大纲的数据。重新生成本卷卷纲后会写入独立的卷纲记录。
              </p>
            )}
          </section>

          {data?.detail ? (
            <section className="card p-4">
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm text-ink">第 {volumeIdx} 卷卷纲</h2>
                <span className="text-2xs text-muted/60">
                  {data.detail.status === "legacy"
                    ? "旧版数据"
                    : data.detail.generatedAt
                      ? `生成于 ${new Date(data.detail.generatedAt).toLocaleString("zh-CN")}`
                      : "已生成"}
                </span>
              </div>
              <VolumeDetail detail={data.detail} />
            </section>
          ) : (
            <div className="card px-6 py-16 text-center">
              <p className="text-sm text-muted">这一卷还没有卷纲</p>
              <p className="mt-1 text-2xs text-muted/60">
                点右上角「生成本卷卷纲」。它只写这一卷，不会重写全书大纲。
              </p>
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-elevated px-4 py-3">
            <span className="text-xs text-muted">
              {next ? `下一卷：第 ${next.idx} 卷《${next.title}》` : "这是最后一卷"}
            </span>
            <div className="flex gap-2">
              <Link href={`/projects/${id}/outline`} className="btn-quiet text-2xs">
                返回全书大纲
              </Link>
              {next ? (
                <Link href={`/projects/${id}/outline/volume/${next.idx}`} className="btn-ghost text-2xs">
                  去下一卷 →
                </Link>
              ) : (
                <Link href={`/projects/${id}/chapters`} className="btn-ghost text-2xs">
                  去排章纲 →
                </Link>
              )}
            </div>
          </div>
        </>
      )}
    </main>
  );
}
