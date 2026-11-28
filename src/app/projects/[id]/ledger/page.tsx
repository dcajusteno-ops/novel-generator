"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { EmptyState, PageHeader, Panel, ProgressBar, SectionHead, Stat, TableWrap } from "@/components/ui/primitives";

const METRICS = [
  "积分",
  "寿命",
  "融合度",
  "清醒度",
  "意识稳定性",
  "完整度",
  "污染率",
  "修正值",
  "倒计时",
] as const;

type Metric = (typeof METRICS)[number];

type RowStatus = "ok" | "mismatch" | "income" | "expense" | "state" | "unbaselined";

interface LedgerRow {
  chapter: number;
  metric: Metric;
  kind: "balance" | "transition" | "gain" | "spend" | "state";
  value: number;
  value2?: number;
  expected?: number;
  expected2?: number;
  diff?: number;
  valueText: string;
  value2Text?: string;
  quote: string;
  pos: number;
  status: RowStatus;
  note?: string;
}

interface LedgerView {
  metric: Metric;
  additive: boolean;
  rows: LedgerRow[];
  stats: {
    events: number;
    chapters: number;
    extractedChapters: number;
    totalChapters: number;
    mismatches: number;
    staleChapters: number[];
    missingChapters: number[];
  };
  extractedAt: number | null;
}

interface TaskView {
  id: string;
  stage: string;
  status: string;
  progress: { message?: string; done?: number; total?: number; current?: number };
  error?: { message?: string };
}

interface ChainPoint {
  chapter: number;
  canonical: number | null;
  delta: number | null;
  conflict: boolean;
}

interface ChainView {
  metric: "积分" | "寿命";
  chapters: ChainPoint[];
  conflicts: number;
  defaultAnchor: number | null;
}

interface ChainEdit {
  chapter: number;
  quote: string;
  find: string;
  replace: string;
  from: number[];
  to: number[];
  reason: string;
}

interface ChainPlan {
  metric: "积分" | "寿命";
  anchorChapter: number;
  edits: ChainEdit[];
  warnings: { chapter?: number; message: string }[];
}

const STATUS: Record<RowStatus, { label: string; cls: string }> = {
  ok: { label: "一致", cls: "badge-ok" },
  mismatch: { label: "不一致", cls: "badge-danger" },
  income: { label: "收入", cls: "badge-primary" },
  expense: { label: "支出", cls: "badge-warn" },
  state: { label: "状态值", cls: "badge-muted" },
  unbaselined: { label: "未定基线", cls: "badge-warn" },
};

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmt(metric: Metric, value: number): string {
  if (metric === "倒计时") {
    const total = Math.max(0, Math.round(value));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  const base = Number.isInteger(value) ? value.toLocaleString("zh-CN") : String(value);
  if (metric === "寿命") return `${base} 小时`;
  if (["融合度", "清醒度", "意识稳定性", "完整度", "污染率", "修正值"].includes(metric)) {
    return `${base}%`;
  }
  return base;
}

function rowOriginal(row: LedgerRow): string {
  if (row.kind === "transition") return `${fmt(row.metric, row.value)} → ${fmt(row.metric, row.value2 ?? 0)}`;
  if (row.kind === "gain") return `+${fmt(row.metric, row.value)}`;
  if (row.kind === "spend") return `-${fmt(row.metric, row.value)}`;
  return fmt(row.metric, row.value);
}

function rowExpected(row: LedgerRow): string {
  if (row.expected === undefined) return "—";
  if (row.kind === "transition") {
    return `${fmt(row.metric, row.expected)} → ${fmt(row.metric, row.expected2 ?? 0)}`;
  }
  if (row.kind === "gain" || row.kind === "spend") return `余额 ${fmt(row.metric, row.expected)}`;
  return fmt(row.metric, row.expected);
}

export default function LedgerPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [metric, setMetric] = useState<Metric>("积分");
  const [data, setData] = useState<LedgerView | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const [fromChapter, setFromChapter] = useState("");
  const [toChapter, setToChapter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [autoLedger, setAutoLedger] = useState(true);
  const [chain, setChain] = useState<ChainView | null>(null);
  const [chainPlan, setChainPlan] = useState<ChainPlan | null>(null);
  const [chainAnchor, setChainAnchor] = useState("");
  const [chainBusy, setChainBusy] = useState(false);
  const [chainError, setChainError] = useState<string | null>(null);
  const [chainNotice, setChainNotice] = useState<string | null>(null);
  const following = useRef(false);

  const load = useCallback(
    async (m: Metric): Promise<LedgerView | null> => {
      const res = await fetch(`/api/projects/${id}/ledger?metric=${encodeURIComponent(m)}`, {
        cache: "no-store",
      });
      const json = (await res.json()) as { ok: boolean; data?: LedgerView; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "读取台账失败");
      setData(json.data);
      return json.data;
    },
    [id],
  );

  const follow = useCallback(
    async (taskId: string) => {
      if (following.current) return;
      following.current = true;
      setRunning(true);
      let finalMessage = "";
      try {
        for (let i = 0; i < 3200; i++) {
          const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
          const json = (await res.json()) as {
            ok: boolean;
            data?: { active: TaskView[]; recent: TaskView[] };
          };
          if (!json.ok || !json.data) throw new Error("读取任务状态失败");
          const task = [...json.data.active, ...json.data.recent].find((t) => t.id === taskId);
          if (task) {
            if (task.progress.message) {
              const p = task.progress;
              setProgress(
                p.done !== undefined && p.total
                  ? `${task.progress.message}（${p.done}/${p.total}）`
                  : task.progress.message,
              );
            }
            if (task.status !== "running" && task.status !== "queued") {
              if (task.status === "failed") throw new Error(task.error?.message ?? "抽取失败");
              finalMessage = task.progress.message ?? "";
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
        await load(metric);
        setNotice(finalMessage || "台账抽取完成");
      } catch (e) {
        setError((e as Error).message);
      } finally {
        following.current = false;
        setRunning(false);
        setProgress("");
      }
    },
    [id, load, metric],
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        await load(metric);
        const autoRes = await fetch(`/api/projects/${id}/ledger/auto`, { cache: "no-store" });
        const autoJson = (await autoRes.json()) as { ok: boolean; data?: { enabled: boolean } };
        if (alive && autoJson.ok && autoJson.data) setAutoLedger(autoJson.data.enabled);
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { active: TaskView[]; recent: TaskView[] };
        };
        if (!alive || !json.ok || !json.data) return;
        const task = [...json.data.active, ...json.data.recent].find(
          (t) => t.stage === "ledger.extract" && (t.status === "running" || t.status === "queued"),
        );
        if (task) void follow(task.id);
      } catch (e) {
        if (alive) setError((e as Error).message);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [id, metric, load, follow]);

  async function startExtract() {
    setError(null);
    setNotice(null);
    setRunning(true);
    setProgress("已提交台账抽取…");

    let chapters: number[] | undefined;
    if (fromChapter.trim() || toChapter.trim()) {
      const from = Number(fromChapter);
      const to = Number(toChapter);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0 || to < from) {
        setError("抽取范围不正确：请填写起始章和结束章");
        setRunning(false);
        setProgress("");
        return;
      }
      chapters = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    }

    try {
      const res = await fetch(`/api/projects/${id}/ledger/extract`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(chapters ? { chapters } : {}),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { taskId?: string };
        error?: { message: string };
      };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "启动失败");
      await follow(json.data.taskId);
    } catch (e) {
      setError((e as Error).message);
      setRunning(false);
      setProgress("");
    }
  }

  async function rebuildStatesNow() {
    const ok = await dialogConfirm(
      "重建全书状态卡？\n\n每章调用一次小模型（120 章约 30–60 分钟），只读正文、不改剧情；已是最新的章会自动跳过，可随时停止。",
    );
    if (!ok) return;
    setError(null);
    setNotice(null);
    setRunning(true);
    setProgress("已提交状态卡重建…");
    try {
      const res = await fetch(`/api/projects/${id}/state/rebuild`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { taskId?: string; running?: boolean };
        error?: { message: string };
      };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "启动失败");
      const taskId = json.data.taskId;
      let finalMessage = "";
      for (let i = 0; i < 3200; i++) {
        const tRes = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const tJson = (await tRes.json()) as {
          ok: boolean;
          data?: { active: TaskView[]; recent: TaskView[] };
        };
        if (!tJson.ok || !tJson.data) throw new Error("读取任务状态失败");
        const task = [...tJson.data.active, ...tJson.data.recent].find((t) => t.id === taskId);
        if (task) {
          if (task.progress.message) {
            const p = task.progress;
            setProgress(p.done !== undefined && p.total ? `${p.message ?? ""}（${p.done}/${p.total}）` : (p.message ?? ""));
          }
          if (task.status !== "running" && task.status !== "queued") {
            if (task.status === "failed") throw new Error(task.error?.message ?? "状态卡重建失败");
            finalMessage = task.progress.message ?? "";
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      setNotice(finalMessage || "状态卡重建完成");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
      setProgress("");
    }
  }

  async function apply() {
    if (!data || !data.additive || data.stats.mismatches === 0) return;
    const ok = await dialogConfirm(
      `按台账替换 ${data.stats.mismatches} 处「${metric}」数字？\n\n请先确认表格里的收支事件已经覆盖所有实际收入/支出；漏抽收支时，修正会把余额改错。\n\n会保存为新的章节版本，不改剧情。`,
    );
    if (!ok) return;
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/ledger/apply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metric }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { changed: number[]; edits: number; skipped: number };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "修正失败");
      await load(metric);
      setNotice(
        `已修正 ${json.data.changed.length} 章 / ${json.data.edits} 处数字${
          json.data.skipped ? `，跳过 ${json.data.skipped} 处（原文位置已变化）` : ""
        }；建议重新抽取台账核对，或去全文检测复查。`,
      );
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function stop() {
    await fetch(`/api/projects/${id}/ledger/extract`, { method: "DELETE" });
  }

  const chainable = metric === "积分" || metric === "寿命";

  const loadChain = useCallback(
    async (m: Metric) => {
      if (m !== "积分" && m !== "寿命") {
        setChain(null);
        setChainPlan(null);
        return;
      }
      const res = await fetch(
        `/api/projects/${id}/continuity/chains?metric=${encodeURIComponent(m)}`,
        { cache: "no-store" },
      );
      const json = (await res.json()) as {
        ok: boolean;
        data?: { chain: ChainView };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "读取数值链失败");
      setChain(json.data.chain);
      setChainPlan(null);
      setChainAnchor(String(json.data.chain.defaultAnchor ?? ""));
    },
    [id],
  );

  useEffect(() => {
    setChainError(null);
    setChainNotice(null);
    void loadChain(metric).catch((e) => setChainError((e as Error).message));
  }, [metric, loadChain]);

  async function runChain(applyIt: boolean) {
    if (!chainable) return;
    if (applyIt) {
      const ok = await dialogConfirm(
        `按第 ${chainAnchor || chain?.defaultAnchor} 章为准对齐「${metric}」余额链？\n\n只改余额数字，不改剧情；每章会保存一个可回滚的修订版本。\n链在缺章处会断开、不跨缺口对齐，请在方案预览里确认后再应用。`,
      );
      if (!ok) return;
    }
    setChainBusy(true);
    setChainError(null);
    setChainNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/continuity/chains`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          metric,
          anchorChapter: Number(chainAnchor) || undefined,
          apply: applyIt,
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          plan: ChainPlan;
          chain: ChainView;
          applied: { applied: number; rejected: number; chapters: number[] } | null;
        };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "生成对齐方案失败");
      setChainPlan(json.data.plan);
      setChain(json.data.chain);
      if (applyIt && json.data.applied) {
        setChainNotice(
          `已对齐 ${json.data.applied.applied} 处 / ${json.data.applied.chapters.length} 章` +
            (json.data.applied.rejected ? `，${json.data.applied.rejected} 处被拒` : ""),
        );
        await load(metric);
        await loadChain(metric);
      } else {
        setChainNotice(`方案：${json.data.plan.edits.length} 处修改`);
      }
    } catch (e) {
      setChainError((e as Error).message);
    } finally {
      setChainBusy(false);
    }
  }

  const mismatchCount = data?.stats.mismatches ?? 0;
  const staleCount = data?.stats.staleChapters.length ?? 0;
  const missingCount = data?.stats.missingChapters.length ?? 0;

  const extractPct =
    data && data.stats.totalChapters > 0
      ? Math.round((data.stats.extractedChapters / data.stats.totalChapters) * 100)
      : 0;

  return (
    <>
      <PageHeader
        kicker="质检"
        title="数值台账"
        desc="按章抽取余额、收支和状态值，先以最早余额为基线滚出唯一台账，再只替换对不上的数字；修正不调用模型、不重写剧情。"
        actions={
          running ? (
            <button className="btn-danger" onClick={stop}>
              停止抽取
            </button>
          ) : (
            <>
              {data?.additive && mismatchCount > 0 && (
                <button className="btn-primary" onClick={apply}>
                  按台账修正（{mismatchCount}）
                </button>
              )}
              <button className="btn-secondary" onClick={rebuildStatesNow} disabled={loading || running}>
                重建状态卡
              </button>
              <button className="btn-primary" onClick={startExtract} disabled={loading}>
                {data?.stats.events ? "重新抽取" : "抽取台账"}
              </button>
            </>
          )
        }
      />

      <Panel className="mt-6" bodyClass="panel-body-tight">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="text-small text-ink">{data ? `${data.metric}台账` : "数值台账"}</span>
              <span className="text-micro text-faint">
                {data?.extractedAt ? `上次抽取 ${fmtTime(data.extractedAt)}` : "还没有台账"}
              </span>
              <span className="text-micro text-faint">
                已抽取 <span className="tabular-nums text-ink2">{data?.stats.extractedChapters ?? 0}</span> /{" "}
                <span className="tabular-nums text-ink2">{data?.stats.totalChapters ?? 0}</span> 章 ·{" "}
                <span className="tabular-nums text-ink2">{data?.stats.events ?? 0}</span> 条事件 ·{" "}
                <span className={`tabular-nums ${mismatchCount ? "text-danger" : "text-ink2"}`}>
                  {mismatchCount}
                </span>{" "}
                处不一致
              </span>
            </div>
            <div className="mt-3 max-w-sm">
              <ProgressBar
                value={running ? Math.max(extractPct, 5) : extractPct}
                tone={running ? "accent" : "primary"}
              />
              <div className="mt-1.5 flex items-center justify-between text-2xs text-faint">
                <span>{running ? "抽取中，切页不会中断" : "已抽取进度"}</span>
                <span className="tabular-nums">{extractPct}%</span>
              </div>
            </div>
            {!data && <div className="mt-2 text-micro text-faint">还没有台账。抽取只读正文，不改任何章节。</div>}
            {running && progress && <div className="mt-2 text-small text-primary">{progress}</div>}
            {error && <div className="mt-2 text-small text-danger">{error}</div>}
            {notice && !error && <div className="mt-2 text-small text-ok">{notice}</div>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-micro text-faint" title="留空表示全书；可先抽一段试跑">
              范围
              <input
                value={fromChapter}
                onChange={(e) => setFromChapter(e.target.value.replace(/\D/g, ""))}
                placeholder="起"
                aria-label="起始章"
                className="input h-8 w-14 px-2 text-center text-micro"
              />
              <span aria-hidden="true">–</span>
              <input
                value={toChapter}
                onChange={(e) => setToChapter(e.target.value.replace(/\D/g, ""))}
                placeholder="止"
                aria-label="结束章"
                className="input h-8 w-14 px-2 text-center text-micro"
              />
              章
            </label>
            <label className="chip cursor-pointer" title="写完一章就自动抽取该章台账">
              <input
                type="checkbox"
                checked={autoLedger}
                onChange={async (e) => {
                  const enabled = e.target.checked;
                  setAutoLedger(enabled);
                  try {
                    await fetch(`/api/projects/${id}/ledger/auto`, {
                      method: "PATCH",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ enabled }),
                    });
                  } catch {
                    setAutoLedger(!enabled);
                  }
                }}
                className="h-3 w-3"
              />
              写完自动抽台账
            </label>
          </div>
        </div>
      </Panel>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {METRICS.map((m) => (
          <button
            key={m}
            onClick={() => {
              setMetric(m);
              setError(null);
              setNotice(null);
            }}
            aria-pressed={metric === m}
            className={`chip cursor-pointer transition-colors ${
              metric === m
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-line bg-elevated text-muted hover:text-ink"
            }`}
          >
            {m}
          </button>
        ))}
        <span className="ml-auto text-micro text-faint">
          {data?.additive ? "可自动对账并修正" : "状态值：只展示时间线，不自动改写"}
        </span>
      </div>

      <section className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="事件" value={data?.stats.events ?? 0} unit="条" />
        <Stat
          label="已抽取章节"
          value={data?.stats.extractedChapters ?? 0}
          unit={`/ ${data?.stats.totalChapters ?? 0} 章`}
        />
        <Stat
          label="不一致"
          value={mismatchCount}
          unit="处"
          hint={data?.additive ? "可自动对账并修正" : "状态值只展示"}
        />
        <Stat label="过期章节" value={staleCount} unit="章" hint={missingCount ? `另有 ${missingCount} 章未抽取` : undefined} />
      </section>

      {(staleCount > 0 || missingCount > 0 || (data && !data.additive)) && (
        <div className="mt-4 space-y-2">
          {staleCount > 0 && (
            <div className="rounded-lg border border-warn/30 bg-warn/[0.07] px-4 py-2.5 text-small leading-relaxed text-warn">
              有 {staleCount} 章的正文在抽取后改过，台账已过期；请重新抽取后再修正。
            </div>
          )}
          {missingCount > 0 && (
            <div className="rounded-lg border border-line bg-elevated px-4 py-2.5 text-small leading-relaxed text-muted">
              还有 {missingCount} 章没有抽取台账。点「{data?.stats.events ? "重新抽取" : "抽取台账"}」补齐。
            </div>
          )}
          {data && !data.additive && (
            <div className="rounded-lg border border-line bg-elevated px-4 py-2.5 text-small leading-relaxed text-muted">
              {data.metric} 是状态值，存在合理波动，不按收支自动改；这里只把每章写到的数值列出来，方便你确认基准。
            </div>
          )}
        </div>
      )}

      {chainable && chain && (
        <Panel
          className="mt-6"
          title="数值链对齐"
          desc={
            `按章列出「${metric}」的章末余额` +
            (chain.conflicts ? ` · ${chain.conflicts} 章内部互相矛盾` : "") +
            "；选一个锚点，程序顺推全链，只改余额数字，不改剧情。"
          }
          actions={
            <>
              <select
                value={chainAnchor}
                onChange={(e) => {
                  setChainAnchor(e.target.value);
                  setChainPlan(null);
                }}
                aria-label="数值链锚点"
                className="input h-8 w-auto text-micro"
              >
                <option value="">默认锚点{chain.defaultAnchor ? `（第 ${chain.defaultAnchor} 章）` : ""}</option>
                {chain.chapters
                  .filter((c) => c.canonical !== null)
                  .map((c) => (
                    <option key={c.chapter} value={c.chapter}>
                      以第 {c.chapter} 章为准（{fmt(metric, c.canonical!)}）
                    </option>
                  ))}
              </select>
              <button className="btn-secondary btn-sm" onClick={() => runChain(false)} disabled={chainBusy}>
                生成方案
              </button>
              <button
                className="btn-primary btn-sm"
                onClick={() => runChain(true)}
                disabled={chainBusy || !chainPlan || chainPlan.edits.length === 0}
              >
                应用对齐{chainPlan ? `（${chainPlan.edits.length}）` : ""}
              </button>
            </>
          }
          bodyClass="p-0"
        >
          {chainError && <div className="border-b border-line px-5 py-2.5 text-small text-danger">{chainError}</div>}
          {chainNotice && !chainError && (
            <div className="border-b border-line px-5 py-2.5 text-small text-ok">{chainNotice}</div>
          )}
          <div className="max-h-72 overflow-auto">
            <table className="table min-w-[520px]">
              <thead className="sticky top-0 z-10 bg-surface">
                <tr>
                  <th>章</th>
                  <th>章末余额</th>
                  <th>本章收支</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {chain.chapters.map((c) => (
                  <tr key={c.chapter}>
                    <td className="whitespace-nowrap">
                      <Link href={`/projects/${id}/chapters/${c.chapter}`} className="text-primary hover:underline">
                        第{c.chapter}章
                      </Link>
                    </td>
                    <td className="whitespace-nowrap tabular-nums text-ink2">
                      {c.canonical === null ? "—" : fmt(metric, c.canonical)}
                    </td>
                    <td className="whitespace-nowrap tabular-nums text-muted">
                      {c.delta === null ? "—" : `${c.delta > 0 ? "+" : ""}${fmt(metric, c.delta)}`}
                    </td>
                    <td className="whitespace-nowrap">
                      {c.conflict ? <span className="badge-danger">章内互斥</span> : <span className="badge-ok">单一值</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {chainPlan && chainPlan.edits.length > 0 && (
            <div className="border-t border-line px-5 py-3">
              <div className="text-micro text-faint">预览（按章分组，整章一起应用）</div>
              <ul className="mt-1.5 space-y-1 text-small text-ink2">
                {chainPlan.edits.map((e, i) => (
                  <li key={`${e.chapter}-${i}`} className="tabular-nums">
                    第{e.chapter}章：{e.from.join("/")} → {e.to.join("/")}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {chainPlan && chainPlan.warnings.length > 0 && (
            <div className="space-y-1 border-t border-line px-5 py-3">
              {chainPlan.warnings.map((w, i) => (
                <div key={i} className="text-small text-warn">
                  {w.chapter ? `第${w.chapter}章：` : ""}
                  {w.message}
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}

      {loading ? (
        <Panel className="mt-5" bodyClass="panel-body">
          <p className="text-small text-muted">读取台账…</p>
          <div className="mt-3 space-y-2">
            <div className="h-10 animate-pulse rounded-lg bg-elevated" />
            <div className="h-10 animate-pulse rounded-lg bg-elevated" />
            <div className="h-10 animate-pulse rounded-lg bg-elevated" />
          </div>
        </Panel>
      ) : !data || data.rows.length === 0 ? (
        <div className="mt-5">
          <EmptyState
            title="还没有抽取到数值"
            desc="点「抽取台账」会按章抽取余额、收支和状态值；正文不会被修改。"
            action={
              <button className="btn-primary btn-sm" onClick={startExtract}>
                抽取台账
              </button>
            }
          />
        </div>
      ) : (
        <section className="mt-5">
          <SectionHead title="条目明细" hint={`${data.metric} · 共 ${data.rows.length} 条`} />
          <TableWrap className="max-h-[65vh] overflow-y-auto">
            <thead className="sticky top-0 z-10 bg-surface">
              <tr>
                <th>章</th>
                <th>类型</th>
                <th>原文</th>
                <th>台账应有</th>
                <th>差额</th>
                <th>原文引用</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row, i) => {
                const meta = STATUS[row.status];
                return (
                  <tr
                    key={`${row.chapter}-${row.pos}-${i}`}
                    className={row.status === "mismatch" ? "bg-danger/5" : ""}
                  >
                    <td className="whitespace-nowrap">
                      <Link href={`/projects/${id}/chapters/${row.chapter}`} className="text-primary hover:underline">
                        第{row.chapter}章
                      </Link>
                    </td>
                    <td className="whitespace-nowrap text-muted">
                      {row.kind === "balance"
                        ? "余额"
                        : row.kind === "transition"
                          ? "结转"
                          : row.kind === "gain"
                            ? "收入"
                            : row.kind === "spend"
                              ? "支出"
                              : "状态值"}
                    </td>
                    <td className="whitespace-nowrap tabular-nums text-ink2">{rowOriginal(row)}</td>
                    <td
                      className={`whitespace-nowrap tabular-nums ${
                        row.status === "mismatch" ? "text-danger" : "text-muted"
                      }`}
                    >
                      {rowExpected(row)}
                    </td>
                    <td className="whitespace-nowrap tabular-nums">
                      {row.diff === undefined ? (
                        <span className="text-faint">—</span>
                      ) : (
                        <span className={row.diff === 0 ? "text-faint" : "text-danger"}>
                          {row.diff > 0 ? "+" : ""}
                          {fmt(row.metric, row.diff)}
                        </span>
                      )}
                    </td>
                    <td className="max-w-[320px] text-muted" title={row.quote}>
                      <span className="line-clamp-2">{row.quote}</span>
                    </td>
                    <td className="whitespace-nowrap">
                      <span className={meta.cls}>{meta.label}</span>
                      {row.note && <span className="ml-1.5 text-micro text-faint">{row.note}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </TableWrap>
        </section>
      )}

      <Panel className="mt-6" title="台账怎么算" desc="先按收支滚动，再只修正对不上的数字。">
        <ul className="space-y-2 text-small text-muted">
          <li>· 以最早明确余额为基线，按正文里的收支事件滚动计算；只替换「余额/结转」里对不上的数字，收支原文保持不动。</li>
          {data?.additive && mismatchCount > 0 && (
            <li className="text-warn">
              · 修正前请先核对表格里的收支事件：台账只按已抽取的收支滚动，如果漏了某笔收入/支出，直接修正会把余额改错。
            </li>
          )}
          <li>· 抽取只读正文，不改任何章节；修正与对齐都会保存为新的章节版本，可以回滚。</li>
          <li>· 宽裕时可以只抽一段章节先试，确认收支抽全了再扩展到全书。</li>
        </ul>
      </Panel>
    </>
  );
}
