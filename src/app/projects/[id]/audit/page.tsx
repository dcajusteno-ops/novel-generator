"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { EmptyState, PageHeader, Panel, Stat } from "@/components/ui/primitives";

type Severity = "error" | "warn" | "info";
type RunMode = "audit" | "fix" | "repair";

interface AuditIssue {
  severity: Severity;
  type: string;
  chapters: number[];
  description: string;
  suggestion?: string;
  source: "local" | "llm" | "rule";
  evidence?: { chapter: number; quote: string }[];
  fingerprint?: string;
  id?: string;
}

interface AuditDiff {
  resolvedCount: number;
  addedCount: number;
  retained: number;
  resolved: AuditIssue[];
  added: AuditIssue[];
}

interface AuditReport {
  createdAt: number;
  mode?: "full" | "facts";
  range: { from: number; to: number };
  stats: {
    chapters: number;
    words: number;
    outlines: number;
    summaries: number;
    failedChunks?: number;
    /** 失败的分段（如 "7-9"），让用户知道哪几段没检出 */
    failedRanges?: string[];
    unverified?: number;
    rawLlm?: number;
  };
  summary: { errors: number; warnings: number; infos: number };
  issues: AuditIssue[];
  diff?: AuditDiff | null;
  counts?: { total: number; carried: number; newFound: number; resolved: number };
}

interface FixQueueItem {
  index: number;
  label: string;
  status: "pending" | "running" | "done" | "failed" | "skipped" | "needsRewrite";
  note?: string;
}

interface TaskView {
  id: string;
  stage: string;
  status: string;
  progress: {
    message?: string;
    done?: number;
    total?: number;
    current?: number;
    fixQueue?: FixQueueItem[];
  };
  error?: { message?: string };
}

const SEVERITY: Record<Severity, { label: string; badge: string; btn: string }> = {
  error: { label: "错误", badge: "badge-danger", btn: "btn-danger" },
  warn: { label: "警告", badge: "badge-warn", btn: "btn-secondary" },
  info: { label: "提示", badge: "badge-muted", btn: "btn-secondary" },
};

const QUEUE_STATUS: Record<string, { label: string; cls: string; dot: string }> = {
  pending: { label: "等待中", cls: "text-muted", dot: "bg-muted/40" },
  running: { label: "修复中", cls: "text-primary", dot: "bg-primary animate-pulse" },
  done: { label: "已解决", cls: "text-ok", dot: "bg-ok" },
  failed: { label: "仍存在", cls: "text-danger", dot: "bg-danger" },
  skipped: { label: "已跳过", cls: "text-muted", dot: "bg-muted/50" },
  needsRewrite: { label: "待重写", cls: "text-warn", dot: "bg-warn" },
};

/** 涉及章节太多（>4）才默认给「整章重写」入口；其余先让模型试定点替换 */
function needsRewrite(issue: AuditIssue): boolean {
  return issue.chapters.length > 4;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fpOf(issue: { fingerprint?: string; id?: string }): string {
  return issue.fingerprint ?? issue.id ?? "";
}

/** 这条问题能不能「以某章为准」锁成事实：只有带数值证据的数值/倒计时类可以 */
type AdjInfo =
  | { kind: "number" | "countdown"; chapter: number; metric: string; pre: string }
  | { kind: "item"; chapter: number; key: string; pre: string };

function adjudicateInfo(issue: AuditIssue): AdjInfo | null {
  const ev = issue.evidence?.[0];
  if (!ev) return null;
  const m = issue.description.match(/(积分|余额|寿命|融合度|倒计时|清醒度|意识稳定|完整度|污染率)/);
  if (m) {
    const metric = m[1] === "意识稳定" ? "意识稳定性" : m[1];
    const pre = ev.quote.match(/\d{1,3}:\d{2}(?::\d{2})?|-?\d[\d,]*/)?.[0] ?? "";
    return { kind: metric === "倒计时" ? "countdown" : "number", chapter: ev.chapter, metric, pre };
  }
  if (issue.type === "物品") {
    const name = issue.description.match(/「([^」]{1,20})」/)?.[1];
    if (name) return { kind: "item", chapter: ev.chapter, key: name, pre: "" };
  }
  return null;
}

function isFixable(issue: AuditIssue): boolean {
  return (
    (issue.source === "llm" || issue.source === "rule") &&
    issue.chapters.length > 0 &&
    Array.isArray(issue.evidence) &&
    issue.evidence.length > 0
  );
}

export default function AuditPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [report, setReport] = useState<AuditReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [mode, setMode] = useState<RunMode>("audit");
  const [auditMode, setAuditMode] = useState<"full" | "facts">("full");
  const [progress, setProgress] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fixQueue, setFixQueue] = useState<FixQueueItem[]>([]);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [adjudicated, setAdjudicated] = useState<string[]>([]);
  const [localBusy, setLocalBusy] = useState(false);
  const following = useRef(false);

  const loadReport = useCallback(async (): Promise<AuditReport | null> => {
    const res = await fetch(`/api/projects/${id}/audit`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: { report: AuditReport | null } };
    const report = json.ok ? (json.data?.report ?? null) : null;
    setReport(report);
    try {
      const ir = await fetch(`/api/projects/${id}/audit/ignore`, { cache: "no-store" });
      const ij = (await ir.json()) as { ok: boolean; data?: { fingerprints: string[] } };
      if (ij.ok && ij.data) setIgnored(ij.data.fingerprints);
    } catch {
      /* 忽略名单读取失败不影响报告 */
    }
    try {
      const fr = await fetch(`/api/projects/${id}/continuity/facts`, { cache: "no-store" });
      const fj = (await fr.json()) as { ok: boolean; data?: { adjudicated: string[] } };
      if (fj.ok && fj.data) setAdjudicated(fj.data.adjudicated ?? []);
    } catch {
      /* 裁决名单读取失败不影响报告 */
    }
    return report;
  }, [id]);

  const resyncLocal = useCallback(async () => {
    setLocalBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/foreshadows/sync`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { local: { removed: number; added: number } | null };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) throw new Error(json.error?.message ?? "重算失败");
      await loadReport();
      setNotice(
        json.data?.local
          ? `本地检查已重算：移除 ${json.data.local.removed} 条、新增 ${json.data.local.added} 条（未调用模型）`
          : "伏笔状态已按章纲重算（未调用模型）",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "重算失败");
    } finally {
      setLocalBusy(false);
    }
  }, [id, loadReport]);

  const follow = useCallback(
    async (taskId: string, nextMode: RunMode) => {
      if (following.current) return;
      following.current = true;
      setRunning(true);
      setMode(nextMode);
      let wasCancelled = false;
      let finalMessage = "";
      try {
        for (let i = 0; i < 1200; i++) {
          const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
          const json = (await res.json()) as {
            ok: boolean;
            data?: { active: TaskView[]; recent: TaskView[] };
          };
          if (!json.ok || !json.data) throw new Error("读取任务状态失败");
          const task = [...json.data.active, ...json.data.recent].find((t) => t.id === taskId);
          if (task) {
            if (task.progress.fixQueue?.length) setFixQueue(task.progress.fixQueue);
            if (task.progress.message) {
              const p = task.progress;
              setProgress(
                p.done !== undefined && p.total
                  ? `${task.progress.message}（${p.done}/${p.total}）`
                  : task.progress.message,
              );
            }
            if (task.status !== "running" && task.status !== "queued") {
              if (task.status === "failed") throw new Error(task.error?.message ?? "任务失败");
              if (task.status === "cancelled") wasCancelled = true;
              finalMessage = task.progress.message ?? "";
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
        const fresh = await loadReport();
        if (wasCancelled) {
          setNotice(nextMode === "fix" ? "已停止修复" : nextMode === "repair" ? "已停止自动修复" : "已停止检测");
        } else if (nextMode === "repair") {
          setNotice(finalMessage || "自动修复完成，报告已更新");
        } else if (nextMode === "fix") {
          if (fresh?.diff && (fresh.diff.resolvedCount > 0 || fresh.diff.addedCount > 0)) {
            setNotice(
              `修复完成：不再出现 ${fresh.diff.resolvedCount} 条，新发现 ${fresh.diff.addedCount} 条，仍在 ${fresh.issues.length} 条`,
            );
          } else {
            setNotice(finalMessage || "修复完成，已重新检测");
          }
        } else {
          setNotice("检测完成");
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        following.current = false;
        setRunning(false);
        setProgress("");
      }
    },
    [id, loadReport],
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        await loadReport();
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: { active: TaskView[]; recent: TaskView[] } };
        if (!alive || !json.ok || !json.data) return;
        const all = [...json.data.active, ...json.data.recent];
        const repairTask = all.find(
          (t) => t.stage === "repair.all" && (t.status === "running" || t.status === "queued"),
        );
        if (repairTask) {
          void follow(repairTask.id, "repair");
          return;
        }
        const fixTask = all.find(
          (t) => t.stage === "audit.fix" && (t.status === "running" || t.status === "queued"),
        );
        if (fixTask) {
          void follow(fixTask.id, "fix");
          return;
        }
        // 页面刷新后恢复上一次的修复列表
        const lastFix = all.find((t) => t.stage === "audit.fix" && (t.progress.fixQueue?.length ?? 0) > 0);
        if (lastFix?.progress.fixQueue?.length) setFixQueue(lastFix.progress.fixQueue);
        const auditTask = all.find(
          (t) => t.stage === "audit" && (t.status === "running" || t.status === "queued"),
        );
        if (auditTask) void follow(auditTask.id, "audit");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [id, loadReport, follow]);

  async function start() {
    setError(null);
    setNotice(null);
    setRunning(true);
    setMode("audit");
    setFixQueue([]);
    setProgress("已提交检测任务…");
    try {
      const res = await fetch(`/api/projects/${id}/audit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: auditMode }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "启动失败");
      await follow(json.data.taskId, "audit");
    } catch (e) {
      setError((e as Error).message);
      setRunning(false);
      setProgress("");
    }
  }

  async function startFix(issues?: number[], rewrite = false) {
    setError(null);
    setNotice(null);
    setRunning(true);
    setMode("fix");
    setProgress("已提交修复任务…");
    if (report) {
      const picked = issues?.length
        ? issues
        : report.issues
            .map((issue, i) => ({ issue, i }))
            .filter(
              ({ issue }) =>
                isFixable(issue) && !ignored.includes(fpOf(issue)) && !adjudicated.includes(issue.id ?? ""),
            )
            .map(({ i }) => i);
      setFixQueue(
        picked.map((i) => {
          const issue = report.issues[i];
          return {
            index: i,
            label: `[${issue.type}] 第${issue.chapters.join("、")}章 ${issue.description.slice(0, 26)}`,
            status: "pending" as const,
          };
        }),
      );
    }
    try {
      const res = await fetch(`/api/projects/${id}/audit/fix`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          rewrite ? { issues, mode: "rewrite" } : issues?.length ? { issues } : {},
        ),
      });
      const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "启动失败");
      await follow(json.data.taskId, "fix");
    } catch (e) {
      setError((e as Error).message);
      setRunning(false);
      setProgress("");
    }
  }

  async function startRepair() {
    setError(null);
    setNotice(null);
    setRunning(true);
    setMode("repair");
    setFixQueue([]);
    setProgress("已提交全书自动修复任务…");
    try {
      const res = await fetch(`/api/projects/${id}/repair`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "启动失败");
      await follow(json.data.taskId, "repair");
    } catch (e) {
      setError((e as Error).message);
      setRunning(false);
      setProgress("");
    }
  }

  async function stop() {
    const path = mode === "repair" ? "/repair" : mode === "fix" ? "/audit/fix" : "/audit";
    await fetch(`/api/projects/${id}${path}`, { method: "DELETE" });
  }

  const fixableCount = report?.issues.filter(isFixable).length ?? 0;
  const queueDone = fixQueue.filter((q) => q.status === "done").length;
  const queueFailed = fixQueue.filter((q) => q.status === "failed").length;
  const queueSkipped = fixQueue.filter((q) => q.status === "skipped").length;
  const queueNeeds = fixQueue.filter((q) => q.status === "needsRewrite").length;

  const visibleIssues = report
    ? report.issues
        .map((issue, i) => ({ issue, i }))
        .filter(({ issue }) => !ignored.includes(fpOf(issue)) && !adjudicated.includes(issue.id ?? ""))
    : [];
  const visibleFixable = visibleIssues.filter(({ issue }) => isFixable(issue)).length;
  const involvedChapters = new Set(visibleIssues.flatMap(({ issue }) => issue.chapters)).size;
  const resolvedCount = report?.counts?.resolved ?? report?.diff?.resolvedCount ?? 0;

  return (
    <>
      <PageHeader
        kicker="质检"
        title="全文检测"
        desc="检查人物、时间线、能力、物品、设定和伏笔的跨章矛盾。只统计能在正文里找到原句的问题，摘要只用于定位；跨段线索也会回正文核对后再计入。"
        actions={
          running ? (
            <button className="btn-danger" onClick={stop}>
              {mode === "repair" ? "停止自动修复" : mode === "fix" ? "停止修复" : "停止检测"}
            </button>
          ) : (
            <>
              <button className="btn-primary" onClick={start} disabled={loading}>
                {report ? "重新检测" : "开始检测"}
              </button>
              {fixableCount > 0 && (
                <button
                  className="btn-secondary"
                  onClick={async () => {
                    const go = await dialogConfirm({
                      title: "逐条定点修复",
                      message: `将逐条修复 ${fixableCount} 条问题。每条约 2 次模型调用，数值/物品类通常 1–2 分钟一条，可随时停止。`,
                      confirmText: "开始修复",
                    });
                    if (!go) return;
                    void startFix();
                  }}
                  disabled={loading}
                >
                  一键修复全部（{fixableCount}）
                </button>
              )}
            </>
          )
        }
      />

      <section className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="问题总数"
          value={visibleIssues.length}
          unit="条"
          hint={report ? `报告共 ${report.issues.length} 条` : "尚未检测"}
        />
        <Stat label="已修复" value={resolvedCount} unit="条" hint="较上一份报告不再出现" />
        <Stat label="待修" value={visibleFixable} unit="条" hint={report ? "可逐条定点修复" : "尚未检测"} />
        <Stat
          label="涉及章数"
          value={involvedChapters}
          unit="章"
          hint={report ? `检测范围 第 ${report.range.from}–${report.range.to} 章` : "尚未检测"}
        />
      </section>

      <Panel
        className="mt-6"
        title="连续性审校"
        desc={
          report
            ? `上次检测：${fmtTime(report.createdAt)} · 第 ${report.range.from}–${report.range.to} 章 · ${report.stats.chapters} 章 / ${report.stats.words.toLocaleString("zh-CN")} 字 · 章纲 ${report.stats.outlines}/${report.stats.chapters} · 摘要 ${report.stats.summaries}/${report.stats.chapters}`
            : "还没有检测记录。建议每写完一卷或一批章节后跑一次。"
        }
        actions={
          running ? undefined : (
            <>
              <button
                className="btn-secondary"
                onClick={async () => {
                  const go = await dialogConfirm({
                    title: "全书自动修复",
                    message:
                      "会依次：重建状态卡 → 重新检测 → 逐批让模型定位并修复矛盾（每条修完立即复检，失败自动回滚）→ 修复后终检。\n\n" +
                      "耗时通常 30–90 分钟（视问题数量），全程可停止；期间不要同时生成章节。",
                    confirmText: "开始修复",
                    danger: true,
                  });
                  if (!go) return;
                  void startRepair();
                }}
                disabled={loading}
              >
                自动修复全书
              </button>
              <button
                className="btn-secondary"
                onClick={() => void resyncLocal()}
                disabled={loading || localBusy}
                title="按章纲回放伏笔状态，并只重算缺章/未完成/章纲/卷结构/到期伏笔这些本地问题，不调用模型"
              >
                {localBusy ? "重算中…" : "重算本地检查"}
              </button>
            </>
          )
        }
        bodyClass="p-0"
      >
        {((running && progress) || error || notice) && (
          <div className="space-y-1.5 border-b border-line px-5 py-3 text-small">
            {running && progress && <div className="text-primary">{progress}</div>}
            {error && <div className="text-danger">{error}</div>}
            {!error && notice && <div className="text-ok">{notice}</div>}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 px-5 py-3">
          <span className="shrink-0 text-micro text-faint">检测模式</span>
          <button
            type="button"
            className={`chip cursor-pointer transition-colors ${
              auditMode === "full"
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-line bg-elevated text-muted hover:text-ink"
            }`}
            onClick={() => setAuditMode("full")}
            disabled={loading || running}
            aria-pressed={auditMode === "full"}
            title="完整检测让模型逐段读正文，能发现叙事性矛盾但调用多"
          >
            完整检测
          </button>
          <button
            type="button"
            className={`chip cursor-pointer transition-colors ${
              auditMode === "facts"
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-line bg-elevated text-muted hover:text-ink"
            }`}
            onClick={() => setAuditMode("facts")}
            disabled={loading || running}
            aria-pressed={auditMode === "facts"}
            title="快速规则检测不调用模型，只核对数值/物品/任务/别名等确定性事实，秒级返回"
          >
            快速（规则检测）
          </button>
          <span className="ml-auto text-micro text-faint">
            {report ? `检测范围：第 ${report.range.from}–${report.range.to} 章` : "尚未检测"}
            {ignored.length > 0 ? ` · 已人工处理 ${ignored.length} 条` : ""}
          </span>
        </div>
      </Panel>

      {!report && !loading && (
        <div className="mt-6">
          <EmptyState
            title="还没有检测报告"
            desc="点「开始检测」把整本书拉一遍：只统计能在正文里找到原句的问题，摘要只用于定位。"
            action={
              <button className="btn-primary btn-sm" onClick={start}>
                开始检测
              </button>
            }
          />
        </div>
      )}

      {fixQueue.length > 0 && (
        <Panel
          className="mt-5"
          title="修复列表"
          desc={
            `已解决 ${queueDone} / 共 ${fixQueue.length}` +
            (queueFailed > 0 ? ` · 仍存在 ${queueFailed}` : "") +
            (queueSkipped > 0 ? ` · 跳过 ${queueSkipped}` : "") +
            (queueNeeds > 0 ? ` · 待重写 ${queueNeeds}` : "")
          }
          actions={
            running && mode === "fix" ? (
              <span className="chip border-accent/40 text-accent">
                <span className="dot animate-pulse bg-accent" />
                逐条修复中…
              </span>
            ) : (
              <button className="btn-quiet btn-sm" onClick={() => setFixQueue([])}>
                收起
              </button>
            )
          }
          bodyClass="p-0"
        >
          <ul className="max-h-64 divide-y divide-line overflow-auto">
            {fixQueue.map((q) => {
              const stopped = q.status === "running" && !running;
              const meta = stopped
                ? { label: "已停止", cls: "text-warn", dot: "bg-warn" }
                : (QUEUE_STATUS[q.status] ?? QUEUE_STATUS.pending);
              return (
                <li key={`${q.index}-${q.label}`} className="flex items-center gap-2.5 px-5 py-2.5 text-small">
                  <span className={`dot ${meta.dot}`} />
                  <span className="min-w-0 flex-1 truncate text-ink2" title={q.label}>
                    {q.label}
                  </span>
                  {q.note && (
                    <span className="max-w-[220px] shrink-0 truncate text-micro text-faint" title={q.note}>
                      {q.note}
                    </span>
                  )}
                  <span className={`w-14 shrink-0 text-right text-micro ${meta.cls}`}>{meta.label}</span>
                </li>
              );
            })}
          </ul>
        </Panel>
      )}

      {!report && loading && (
        <Panel className="mt-5" bodyClass="panel-body">
          <p className="text-small text-muted">读取上次报告…</p>
          <div className="mt-3 space-y-2">
            <div className="h-3 w-40 animate-pulse rounded bg-elevated" />
            <div className="h-3 w-64 animate-pulse rounded bg-elevated" />
            <div className="h-3 w-52 animate-pulse rounded bg-elevated" />
          </div>
        </Panel>
      )}

      {report && (
        <>
          <div className="mt-4 space-y-2">
            {report.mode === "facts" && (
              <div className="rounded-lg border border-warn/30 bg-warn/[0.07] px-4 py-2.5 text-small leading-relaxed text-warn">
                这份报告来自「快速（规则检测）」：不调用模型，只核对数值算术、物品复得、任务重复、别名冲突等确定性事实，秒级返回。叙事性矛盾（人物动机、信息越界、时间线说法）仍需「完整检测」。
              </div>
            )}

            {(report.stats.failedChunks ?? 0) > 0 && (
              <div className="rounded-lg border border-warn/30 bg-warn/[0.07] px-4 py-2.5 text-small leading-relaxed text-warn">
                有 {report.stats.failedChunks} 个分段检测失败（超时/接口错误）
                {report.stats.failedRanges?.length ? `：第 ${report.stats.failedRanges.join("、")} 章` : ""}
                ，这几段里的问题本次没检出；建议等模型稳定后对这几段单独再跑一次。
              </div>
            )}

            {(report.stats.unverified ?? 0) > 0 && (
              <div className="rounded-lg border border-line bg-elevated px-4 py-2.5 text-small leading-relaxed text-muted">
                已过滤 {report.stats.unverified} 条
                {report.stats.rawLlm ? `（模型共报出 ${report.stats.rawLlm} 条）` : ""}
                无法在正文中定位的问题：摘要转述、回忆当成本次发生、或模型臆测，都不计入下面的列表。
              </div>
            )}

            {report.issues.some((i) => i.source === "llm" && (i.evidence?.length ?? 0) === 0) && (
              <div className="rounded-lg border border-warn/30 bg-warn/[0.07] px-4 py-2.5 text-small leading-relaxed text-warn">
                这份报告来自旧版检测：模型问题没有原文依据，不能自动修复。请先点「重新检测」生成可核对的新报告。
              </div>
            )}
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <span className="badge-danger">错误 {report.summary.errors}</span>
            <span className="badge-warn">警告 {report.summary.warnings}</span>
            <span className="badge-muted">提示 {report.summary.infos}</span>
            {report.counts && (
              <span className="text-micro text-faint">
                本轮 {report.counts.total} 条：沿续 {report.counts.carried} · 新检出 {report.counts.newFound}
                {report.counts.resolved > 0 ? ` · 上轮已消失 ${report.counts.resolved}` : ""}
              </span>
            )}
            {report.diff && (report.diff.resolvedCount > 0 || report.diff.addedCount > 0) && (
              <>
                <span className="text-micro text-ok">不再出现 {report.diff.resolvedCount}</span>
                <span className="text-micro text-danger">新发现 {report.diff.addedCount}</span>
                <span className="text-micro text-faint">仍在 {report.diff.retained}</span>
              </>
            )}
            {fixableCount > 0 && (
              <span className="text-micro text-primary/80">
                全部 {fixableCount} 条可逐条定点修复：模型只给最小替换片段，跨章结构问题会转「整章重写」
              </span>
            )}
            <span className="ml-auto text-micro text-faint">
              检测范围：第 {report.range.from}–{report.range.to} 章
              {ignored.length > 0 ? ` · 已人工处理 ${ignored.length} 条` : ""}
            </span>
          </div>

          <Panel
            className="mt-4"
            title="问题列表"
            desc={
              report.issues.length
                ? `检测范围 第 ${report.range.from}–${report.range.to} 章 · 列表 ${visibleIssues.length} 条`
                : undefined
            }
            bodyClass="p-0"
          >
            {report.issues.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  title={(report.stats.failedChunks ?? 0) > 0 ? "这一段没检出问题" : "没有发现明显问题"}
                  desc={
                    (report.stats.failedChunks ?? 0) > 0
                      ? "有分段检测失败，不能当作全书没问题；建议对失败分段单独再跑一次。"
                      : "结构完整，跨章检查也没有报出矛盾。"
                  }
                />
              </div>
            ) : visibleIssues.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  title="这一轮的问题都已处理"
                  desc="标记为已人工处理、或以某章为准锁定的条目，不再出现在列表里。"
                />
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {visibleIssues.map(({ issue, i }) => {
                  const meta = SEVERITY[issue.severity];
                  const fixable = isFixable(issue);
                  return (
                    <li key={i} className="px-5 py-3.5">
                      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <span className={meta.badge}>{meta.label}</span>
                          <span className="badge-primary">{issue.type}</span>
                          <span className="text-micro text-faint">
                            {issue.source === "local" ? "结构检查" : "模型审校"}
                          </span>
                          <span className="flex flex-wrap items-center gap-1">
                            {Array.from(new Set(issue.chapters))
                              .slice(0, 6)
                              .map((n) => (
                                <Link
                                  key={`ch-${n}`}
                                  href={`/projects/${id}/chapters/${n}`}
                                  className="chip cursor-pointer text-primary hover:border-primary/40"
                                >
                                  第{n}章
                                </Link>
                              ))}
                          </span>
                        </div>
                        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
                          <span className={fixable ? "badge-warn" : "badge-muted"}>
                            {fixable ? "待修复" : "结构问题"}
                          </span>
                          {fixable &&
                            (needsRewrite(issue) ? (
                              <button
                                className={`btn-sm ${meta.btn}`}
                                onClick={async () => {
                                  const go = await dialogConfirm({
                                    title: "整章重写",
                                    message:
                                      "跨章结构问题用最小补丁修不干净，将整章重写较晚的一章并复检。可能膨胀字数、耗时 5–10 分钟。",
                                    confirmText: "整章重写",
                                    danger: true,
                                  });
                                  if (!go) return;
                                  void startFix([i], true);
                                }}
                                disabled={running}
                                title="整章重写：跨章结构问题的最小补丁容易改坏，改用整章重写"
                              >
                                整章重写
                              </button>
                            ) : (
                              <button
                                className="btn-secondary btn-sm"
                                onClick={() => void startFix([i])}
                                disabled={running}
                                title="只修这一条：模型给最小替换片段，程序校验后原地改写，再单独验证"
                              >
                                定点修复
                              </button>
                            ))}
                          {fpOf(issue) && (
                            <button
                              className="btn-quiet btn-sm"
                              onClick={async () => {
                                const fp = fpOf(issue);
                                if (!(await dialogConfirm("标记为已人工处理？之后检测和修复队列都不再显示这一条。"))) return;
                                await fetch(`/api/projects/${id}/audit/ignore`, {
                                  method: "POST",
                                  headers: { "content-type": "application/json" },
                                  body: JSON.stringify({ fingerprint: fp }),
                                });
                                setIgnored((v) => (v.includes(fp) ? v : [...v, fp]));
                              }}
                              disabled={running}
                              title="已人工确认不是问题：从列表中隐藏，不再反复修复"
                            >
                              已人工处理
                            </button>
                          )}
                          {(() => {
                            const info = adjudicateInfo(issue);
                            if (!info) return null;
                            return (
                              <button
                                className="btn-primary btn-sm"
                                onClick={async () => {
                                  let kind: string;
                                  let keyName: string;
                                  let value: unknown;
                                  if (info.kind === "item") {
                                    const raw = await dialogPrompt({
                                      title: "锁定物品状态",
                                      message: `以第 ${info.chapter} 章为准，「${info.key}」的状态是？（held 持有 / lost 已失去 / used 已用掉 / destroyed 已毁）`,
                                      defaultValue: "held",
                                    });
                                    if (raw == null) return;
                                    const t = raw.trim();
                                    if (!["held", "lost", "used", "destroyed"].includes(t)) {
                                      dialogAlert("状态只能是 held / lost / used / destroyed");
                                      return;
                                    }
                                    kind = "item";
                                    keyName = info.key;
                                    value = t;
                                  } else {
                                    const raw = await dialogPrompt({
                                      title: "锁定数值",
                                      message: `以第 ${info.chapter} 章为准，把「${info.metric}」锁定为多少？（倒计时用 mm:ss）`,
                                      defaultValue: String(info.pre),
                                    });
                                    if (raw == null) return;
                                    const t = raw.trim();
                                    let num: number;
                                    if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(t)) {
                                      const p = t.split(":").map(Number);
                                      num = p.length === 2 ? p[0] * 60 + p[1] : p[0] * 3600 + p[1] * 60 + p[2];
                                    } else {
                                      num = Number(t.replace(/[,，\s]/g, ""));
                                    }
                                    if (!Number.isFinite(num)) {
                                      dialogAlert("数值不合法");
                                      return;
                                    }
                                    kind = info.kind;
                                    keyName = info.metric;
                                    value = num;
                                  }
                                  const res = await fetch(`/api/projects/${id}/continuity/facts`, {
                                    method: "POST",
                                    headers: { "content-type": "application/json" },
                                    body: JSON.stringify({
                                      kind,
                                      key: keyName,
                                      chapterIdx: info.chapter,
                                      value,
                                      issueId: issue.id,
                                      note: "审计页人工裁决",
                                    }),
                                  });
                                  const json = (await res.json()) as {
                                    ok?: boolean;
                                    data?: { applied?: { applied: number; rejected: number } | null };
                                    error?: { message?: string };
                                  };
                                  if (!res.ok || !json.ok) {
                                    dialogAlert(json.error?.message ?? "锁定失败");
                                    return;
                                  }
                                  if (issue.id) setAdjudicated((v) => (v.includes(issue.id!) ? v : [...v, issue.id!]));
                                  setNotice(
                                    `已锁定：${keyName} 以第 ${info.chapter} 章为准` +
                                      (json.data?.applied ? `（回写 ${json.data.applied.applied} 处）` : ""),
                                  );
                                  await loadReport();
                                }}
                                disabled={running}
                                title="一次选边：把这一章的数值/物品状态定为全书事实，之后修复与终检都以它为准"
                              >
                                以本章为准
                              </button>
                            );
                          })()}
                        </div>
                      </div>
                      <p className="mt-2 text-body leading-relaxed text-ink">{issue.description}</p>
                      {issue.evidence && issue.evidence.length > 0 && (
                        <div className="inset mt-2 space-y-1 px-3 py-2 text-micro italic text-muted">
                          {issue.evidence.map((e, k) => (
                            <div key={`${e.chapter}-${k}`}>
                              第{e.chapter}章原文：{e.quote}
                            </div>
                          ))}
                        </div>
                      )}
                      {issue.suggestion && <p className="mt-1.5 text-small text-muted">建议：{issue.suggestion}</p>}
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </>
      )}
    </>
  );
}
