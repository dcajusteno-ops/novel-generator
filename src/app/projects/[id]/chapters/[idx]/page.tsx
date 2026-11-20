"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

interface Gate {
  key: string;
  name: string;
  level: string;
  status: string;
  value: string;
  expected: string;
  detail?: string;
}
interface ChapterData {
  chapter: {
    id: string;
    chapterIdx: number;
    title: string;
    content: string;
    wordCount: number;
    status: string;
    version: number;
    generatedAt?: number | null;
    updatedAt?: number;
    quality: { verdict?: string; errors?: number; warns?: number } | null;
  } | null;
  outline: {
    goal: string;
    cast: string[];
    hookType: string | null;
    hookText: string | null;
    mustHit: string[];
    wordBudget: number;
    status: string;
  } | null;
  summary: { l1: string; l2: string; mood: string } | null;
  quality: { metrics: Record<string, unknown>; gates: Gate[]; verdict: string; stage: string } | null;
}
interface ContextSegment {
  key: string;
  label: string;
  chars: number;
  tokens: number;
  dropped?: boolean;
  note?: string;
}
interface ContextData {
  segments: ContextSegment[];
  estTokens: number;
  missing: string[];
  system: string;
  user: string;
}

interface TaskView {
  id: string;
  stage: string;
  scopeKey: string;
  status: string;
  progress: { message?: string; current?: number; chars?: number };
  updatedAt?: number;
  error?: { message: string };
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  streaming: "生成中",
  generated: "已生成",
  needs_review: "待审阅",
  accepted: "已通过",
  deslopped: "已去AI味",
};

export default function ChapterEditor() {
  const params = useParams<{ id: string; idx: string }>();
  const { id, idx } = params;
  const [data, setData] = useState<ChapterData | null>(null);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"" | "generate" | "deslop" | "save" | "fix">("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deslopDiff, setDeslopDiff] = useState<{ before: number; after: number; text: string } | null>(null);
  const [tab, setTab] = useState<"quality" | "context">("quality");
  const [ctx, setCtx] = useState<ContextData | null>(null);
  const [ctxBusy, setCtxBusy] = useState(false);
  const [ctxError, setCtxError] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/chapters/${idx}`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: ChapterData; error?: { message: string } };
    if (json.ok && json.data) {
      setData(json.data);
      setDraft(json.data.chapter?.content ?? "");
      setDirty(false);
    } else setError(json.error?.message ?? "加载失败");
  }, [id, idx]);

  const loadContext = useCallback(async () => {
    setCtxBusy(true);
    setCtxError(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/context`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: ContextData; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "加载失败");
      setCtx(json.data);
    } catch (e) {
      setCtxError((e as Error).message);
    } finally {
      setCtxBusy(false);
    }
  }, [id, idx]);

  useEffect(() => {
    void load();
  }, [load]);

  // 如果生成任务是在别的页面启动的（或切页离开），回来后自动接上进度
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { active: TaskView[]; recent: TaskView[] };
        };
        if (!alive || !json.ok || !json.data) return;
        const fresh = (t: TaskView) =>
          (t.status === "running" || t.status === "queued") &&
          (!t.updatedAt || Date.now() - t.updatedAt < 120_000);
        const all = [...json.data.active, ...json.data.recent];
        const job = all.find((t) => t.stage === "chapter.write" && t.scopeKey === String(idx) && fresh(t));
        if (!job) return;

        setBusy("generate");
        for (let i = 0; i < 1200 && alive; i++) {
          const r = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
          const j = (await r.json()) as { ok: boolean; data?: { active: TaskView[]; recent: TaskView[] } };
          if (!j.ok || !j.data) break;
          const t = [...j.data.active, ...j.data.recent].find((x) => x.id === job.id);
          if (!t) break;
          if (t.progress.chars) setNotice(`生成中：约 ${t.progress.chars} 字`);
          if (t.status !== "running" && t.status !== "queued") {
            await load();
            setBusy("");
            setNotice(t.status === "done" ? "生成完成" : t.error?.message ?? "已停止");
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        setBusy("");
      } catch {
        /* 没有任务就正常显示 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [id, idx, load]);

  async function generate() {
    setBusy("generate");
    setError(null);
    setNotice(null);
    setDraft("");
    setDirty(true);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/generate`, {
        method: "POST",
        headers: { accept: "text/event-stream" },
      });
      if (!res.ok || !res.body) {
        const j = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let acc = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = frame.split("\n").find((l) => l.startsWith("event:"))?.slice(6).trim();
          const dl = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!ev || !dl) continue;
          const payload = JSON.parse(dl.slice(5).trim()) as Record<string, unknown>;
          if (ev === "delta") {
            acc += String(payload.delta ?? "");
            setDraft(acc);
          }
          if (ev === "check") setNotice(`体检：${String(payload.summary)}｜判定 ${String(payload.verdict)}`);
          if (ev === "error") throw new Error(String(payload.message));
        }
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function deslop() {
    setBusy("deslop");
    setError(null);
    setNotice(null);
    setDeslopDiff(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/deslop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { result: { changed: boolean; before: { aiTotal: number }; after: { aiTotal: number }; reason?: string } };
        error?: { message: string };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "改写失败");
      const r = json.data!.result;
      if (r.changed) {
        setNotice(`去 AI 味完成：命中 ${r.before.aiTotal} → ${r.after.aiTotal}`);
        setDeslopDiff({ before: r.before.aiTotal, after: r.after.aiTotal, text: "已保存为新版本" });
        await load();
      } else {
        setNotice(r.reason ?? "没有改写");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function recheck() {
    setRechecking(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/check`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { metrics: Record<string, unknown>; gates: Gate[]; verdict: string; summary: string };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "体检失败");
      const d = json.data;
      setData((prev) =>
        prev ? { ...prev, quality: { metrics: d.metrics, gates: d.gates, verdict: d.verdict, stage: "manual" } } : prev,
      );
      setNotice(`体检完成：${d.summary}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRechecking(false);
    }
  }

  async function fixBySuggestions() {
    const failedKeys = (data?.quality?.gates ?? []).filter((g) => g.status === "fail").map((g) => g.key);
    if (failedKeys.length === 0) return;
    setBusy("fix");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/fix`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gateKeys: failedKeys }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { result: { summary: string; wordCount: number; fixed: number } };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "修改失败");
      setNotice(`按建议修改完成：${json.data.result.summary}（已保存为新版本）`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function save() {
    setBusy("save");
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: draft }),
      });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "保存失败");
      setNotice("已保存为新版本");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  const ch = data?.chapter;
  const gates = data?.quality?.gates ?? [];
  const words = draft.replace(/\s/g, "").length;

  return (
    <main className="mx-auto max-w-6xl px-6 py-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <Link href={`/projects/${id}`} className="text-2xs text-muted hover:text-ink">
            ← 工作台
          </Link>
          <h1 className="mt-2 font-ui text-xl font-semibold">
            第 {idx} 章
            {ch?.title ? <span className="ml-2 text-sm font-normal text-muted">{ch.title}</span> : null}
          </h1>
          <div className="mt-1 flex items-center gap-2 text-2xs text-muted">
            <span>{words} 字</span>
            {ch && <span>· {STATUS_LABEL[ch.status] ?? ch.status}</span>}
            {ch && <span>· v{ch.version}</span>}
            {ch?.generatedAt && <span>· 生成于 {formatTime(ch.generatedAt)}</span>}
            {data?.outline?.status && <span>· 章纲 {data.outline.status}</span>}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button className="btn-ghost" onClick={generate} disabled={busy !== ""}>
            {busy === "generate" ? "生成中…" : ch?.content ? "重新生成" : "生成本章"}
          </button>
          <button className="btn-ghost" onClick={deslop} disabled={busy !== "" || !ch?.content}>
            {busy === "deslop" ? "改写中…" : "去 AI 味"}
          </button>
          <button className="btn-primary" onClick={save} disabled={busy !== "" || !dirty}>
            {busy === "save" ? "保存中…" : "保存"}
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</div>
      )}
      {notice && (
        <div className="mb-3 rounded-lg border border-ok/40 bg-ok/10 px-3 py-2 text-xs text-ok">{notice}</div>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        <section className="card p-5">
          {data?.outline && (
            <div className="mb-3 rounded-lg border border-line bg-elevated px-3 py-2">
              <div className="text-2xs text-muted">本章目标</div>
              <div className="mt-0.5 text-xs text-ink">{data.outline.goal}</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {data.outline.mustHit.slice(0, 4).map((m, i) => (
                  <span key={i} className="chip text-2xs">
                    ✓ {m}
                  </span>
                ))}
                {data.outline.hookType && <span className="chip text-2xs text-accent">断章：{data.outline.hookType}</span>}
              </div>
            </div>
          )}
          <textarea
            ref={taRef}
            className="prose-body min-h-[520px] w-full resize-y border-0 bg-transparent p-0 focus:outline-none"
            style={{ background: "#221A28" }}
            value={draft}
            placeholder="点右上角「生成本章」，或直接在这里写。"
            onChange={(e) => {
              setDraft(e.target.value);
              setDirty(true);
            }}
            spellCheck={false}
          />
        </section>

        <aside className="space-y-3">
          <div className="flex gap-1 rounded-lg border border-line bg-elevated p-1">
            <button
              className={`flex-1 rounded px-2 py-1 text-2xs transition-colors ${
                tab === "quality" ? "bg-surface text-ink" : "text-muted hover:text-ink"
              }`}
              onClick={() => setTab("quality")}
            >
              质量
            </button>
            <button
              className={`flex-1 rounded px-2 py-1 text-2xs transition-colors ${
                tab === "context" ? "bg-surface text-ink" : "text-muted hover:text-ink"
              }`}
              onClick={() => {
                setTab("context");
                if (!ctx && !ctxBusy) void loadContext();
              }}
            >
              上下文
            </button>
          </div>

          {tab === "quality" ? (
            <section className="card p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="text-xs font-medium text-muted">质量门禁</h2>
                <button
                  className="text-2xs text-primary hover:underline disabled:opacity-40"
                  onClick={recheck}
                  disabled={rechecking || dirty || !ch?.content}
                  title={dirty ? "先保存当前修改再体检" : !ch?.content ? "还没有正文" : "按当前已保存正文重跑 12 条门禁"}
                >
                  {rechecking ? "体检中…" : "重新体检"}
                </button>
              </div>
              {gates.length === 0 ? (
                <p className="text-2xs text-muted/60">还没有体检数据，生成后自动跑</p>
              ) : (
                <div className="space-y-1">
                  {gates.map((g) => (
                    <div key={g.key} className="flex items-start gap-2 text-2xs leading-5">
                      <span
                        className={
                          g.status === "pass"
                            ? "text-ok"
                            : g.status === "fail"
                              ? g.level === "error"
                                ? "text-danger"
                                : "text-warn"
                              : "text-muted/40"
                        }
                      >
                        {g.status === "pass" ? "✓" : g.status === "fail" ? "✕" : "–"}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-muted">{g.name}</span>
                          <span className="shrink-0 text-muted/60">{g.value}</span>
                        </div>
                        {g.status === "fail" && g.detail && <div className="text-muted/50">{g.detail}</div>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {gates.some((g) => g.status === "fail") && (
                <button
                  className="btn-ghost mt-3 w-full text-2xs"
                  onClick={fixBySuggestions}
                  disabled={busy !== "" || dirty}
                  title={dirty ? "先保存当前修改，再按建议修改" : "把失败项回喂模型，只修这些问题"}
                >
                  {busy === "fix" ? "按建议修改中…" : "按建议修改失败项"}
                </button>
              )}
              {deslopDiff && (
                <div className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-2 py-1.5 text-2xs text-ok">
                  去 AI 味：{deslopDiff.before} → {deslopDiff.after} 处
                </div>
              )}
            </section>
          ) : (
            <section className="card p-4">
              <div className="mb-2 flex items-baseline justify-between">
                <h2 className="text-xs font-medium text-muted">上下文</h2>
                <span className="text-2xs text-muted/60">
                  {ctx ? `约 ${ctx.estTokens} tokens` : ctxBusy ? "组装中…" : "—"}
                </span>
              </div>
              {ctxError && (
                <div className="rounded-lg border border-danger/40 bg-danger/10 px-2 py-1.5 text-2xs text-danger">
                  {ctxError}
                </div>
              )}
              {ctx?.missing && ctx.missing.length > 0 && (
                <div className="mb-2 rounded-lg border border-warn/40 bg-warn/10 px-2 py-1.5 text-2xs text-warn">
                  缺少：{ctx.missing.join("、")}——生成会按降级处理
                </div>
              )}
              {ctx && (
                <>
                  <div className="space-y-1">
                    {ctx.segments.map((s) => (
                      <div key={s.key} className="rounded border border-line bg-elevated px-2 py-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-2xs text-ink">{s.label}</span>
                          <span className="shrink-0 text-2xs text-muted/60">
                            {s.chars} 字 · {s.tokens} tok
                          </span>
                        </div>
                        {s.note && <div className="mt-0.5 text-2xs text-warn">{s.note}</div>}
                        {s.dropped && <div className="mt-0.5 text-2xs text-muted/50">已裁剪</div>}
                      </div>
                    ))}
                  </div>
                  <div className="mt-2 flex items-center justify-between">
                    <span className="text-2xs text-muted/50">纯规则组装，不调模型</span>
                    <button className="text-2xs text-primary hover:underline" onClick={loadContext} disabled={ctxBusy}>
                      刷新
                    </button>
                  </div>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-2xs text-primary">查看完整提示词</summary>
                    <div className="mt-2 space-y-2">
                      <div>
                        <div className="text-2xs text-muted">system</div>
                        <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded border border-line bg-[#1d1622] p-2 text-2xs leading-relaxed text-muted">
                          {ctx.system}
                        </pre>
                      </div>
                      <div>
                        <div className="text-2xs text-muted">user</div>
                        <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded border border-line bg-[#1d1622] p-2 text-2xs leading-relaxed text-muted">
                          {ctx.user}
                        </pre>
                      </div>
                    </div>
                  </details>
                </>
              )}
            </section>
          )}

          {data?.summary && (
            <section className="card p-4">
              <h2 className="mb-2 text-xs font-medium text-muted">本章摘要</h2>
              <p className="text-2xs leading-relaxed text-ink">{data.summary.l1}</p>
              <p className="mt-2 max-h-40 overflow-auto text-2xs leading-relaxed text-muted">{data.summary.l2}</p>
            </section>
          )}
        </aside>
      </div>
    </main>
  );
}
