"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { EmptyState, PageHeader, Panel, ProgressBar } from "@/components/ui/primitives";
import VolumeDetail, { type VolumeDetailData } from "./volume-detail";

interface BookDetail {
  readerPromise: string;
  coreConflict: string;
  protagonistArc: string;
  worldStakes: string;
  emotionalLine: string;
  openingPromise: string;
  midpoint: string;
  climax: string;
  darkNight: string;
  characterArcs: { name: string; role: string; want: string; flaw: string; arc: string }[];
  factions: { name: string; goal: string; resource: string; conflict: string }[];
  subplots: { name: string; setup: string; payoff: string; volumes?: number[] }[];
  turningPoints: { volumeIdx: number; event: string; impact: string }[];
  powerProgression: { volumeIdx: number; gain: string; cost: string }[];
  pacingPlan: { volumeIdx: number; pace: string; note: string }[];
  taboos: string[];
}

interface OutlineState {
  book: {
    logline: string;
    theme: string;
    ending: string;
    acts: { name: string; goal: string; turn: string }[];
    detail: BookDetail | null;
    generatedAt: number | null;
  } | null;
  volumes: {
    idx: number;
    title: string;
    fromChapter: number;
    toChapter: number;
    goal: string;
    hasDetail: boolean;
    detailStatus: string | null;
  }[];
  volumeOutlines: VolumeDetailData[];
  foreshadows: { key: string; plantAt: number; dueAt: number; note?: string }[];
  issues: { level: string; message: string }[];
  generatedAt: number | null;
  legacy: boolean;
}

interface VAlignVolume {
  volumeIdx: number;
  ok: boolean;
  checked: number;
  issues: { level: string; message: string; code: string }[];
}

interface VerifyIssue {
  level: string;
  message: string;
  chapterIdx?: number;
  volumeIdx?: number;
}

interface TaskRow {
  id: string;
  stage: string;
  status: string;
  progress?: { message?: string; current?: number; done?: number; total?: number };
  error?: { message?: string };
}

interface VerifyView {
  book: VerifyIssue[];
  volumes: VAlignVolume[];
  chapters: { chapterIdx: number; ok: boolean; issues: VerifyIssue[] }[];
  summary: {
    volumes: number;
    volumeWarn: number;
    volumeError: number;
    chapters: number;
    chapterWarn: number;
    chapterError: number;
    bookError: number;
    bookWarn: number;
    ok: boolean;
  };
}

export default function OutlinePage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [outline, setOutline] = useState<OutlineState | null>(null);
  const [title, setTitle] = useState("");
  const [target, setTarget] = useState(60);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<{ level: string; message: string }[]>([]);
  const [alignment, setAlignment] = useState<
    { volumes: VAlignVolume[]; summary: { volumes: number; warn: number; error: number } } | null
  >(null);
  const [verify, setVerify] = useState<VerifyView | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [fsRows, setFsRows] = useState<
    { key: string; status: string; due_chapter: number | null; payoff_chapter: number | null; note: string | null }[]
  >([]);
  const [fsBusy, setFsBusy] = useState("");

  interface ContractView {
    scope: string;
    refIdx: number;
    status: string;
    errors: string[];
    updatedAt: number;
  }
  const [contracts, setContracts] = useState<ContractView[]>([]);
  const [contractsBusy, setContractsBusy] = useState(false);

  const loadContracts = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${id}/contracts`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: { contracts: ContractView[] } };
      if (json.ok && json.data) setContracts(json.data.contracts);
    } catch {
      /* 契约卡是辅助信息，失败不打断大纲页 */
    }
  }, [id]);

  const revalidateContracts = useCallback(async () => {
    setContractsBusy(true);
    try {
      const res = await fetch(`/api/projects/${id}/contracts`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: { contracts: ContractView[] }; error?: { message?: string } };
      if (!res.ok || !json.ok) throw new Error(json.error?.message ?? "校验失败");
      if (json.data) setContracts(json.data.contracts);
    } catch {
      /* 失败保持原样 */
    } finally {
      setContractsBusy(false);
    }
  }, [id]);

  const loadForeshadows = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${id}/foreshadows`, { cache: "no-store" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { foreshadows: { key: string; status: string; due_chapter: number | null; payoff_chapter: number | null; note: string | null }[] };
      };
      if (json.ok && json.data) setFsRows(json.data.foreshadows);
    } catch {
      /* 伏笔状态表不是主流程，失败不打断大纲页 */
    }
  }, [id]);

  const markForeshadow = useCallback(
    async (key: string, status: "paid_off" | "abandoned" | "planned") => {
      setFsBusy(key);
      try {
        const res = await fetch(`/api/projects/${id}/foreshadows`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key, status }),
        });
        const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
        if (!res.ok || !json.ok) throw new Error(json.error?.message ?? "更新失败");
        await loadForeshadows();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setFsBusy("");
      }
    },
    [id, loadForeshadows],
  );

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/outline`, { cache: "no-store" });
    const json = (await res.json()) as {
      ok: boolean;
      data?: {
        outline: OutlineState;
        alignment?: {
          volumes: { volumeIdx: number; ok: boolean; checked: number; issues: { level: string; message: string; code: string }[] }[];
          summary: { volumes: number; warn: number; error: number };
        };
        project: { title: string; targetChapters: number };
      };
      error?: { message: string };
    };
    if (json.ok && json.data) {
      setOutline(json.data.outline);
      setAlignment(json.data.alignment ?? null);
      setTitle(json.data.project.title);
      setTarget(json.data.project.targetChapters);
    } else setError(json.error?.message ?? "加载失败");
    setLoading(false);
  }, [id]);

  // 一键重算数值链：卷初接上一卷卷末，卷末由本卷收支算出，顺带夹掉倒计时倒流/阶位倒退
  const [rebalanceBusy, setRebalanceBusy] = useState(false);
  const [rebalanceNote, setRebalanceNote] = useState("");
  const rebalanceChain = useCallback(async () => {
    setRebalanceBusy(true);
    setRebalanceNote("");
    try {
      const res = await fetch(`/api/projects/${id}/outline/contracts/rebalance`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeChapters: true }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          rebuild: {
            volumes: number;
            changedVolumes: number;
            chapterRows: number;
            metricsAdjusted: number;
            clamped: number;
            notes: { volumeIdx: number; message: string }[];
          };
          rebalance?: { changedVolumes: number; volumes: number };
        };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) throw new Error(json.error?.message ?? "重算失败");
      const r = json.data!.rebuild;
      if (r) {
        setRebalanceNote(
          r.changedVolumes === 0 && r.chapterRows === 0
            ? "数值链本来就是自洽的，没有改动"
            : `已重算 ${r.changedVolumes}/${r.volumes} 卷、${r.chapterRows} 章：调整 ${r.metricsAdjusted} 项数值` +
                (r.clamped ? `、夹回上下限 ${r.clamped} 处` : ""),
        );
      } else {
        const rb = json.data!.rebalance;
        setRebalanceNote(rb && rb.changedVolumes > 0 ? `已重算 ${rb.changedVolumes}/${rb.volumes} 卷` : "没有需要改的卷");
      }
      await revalidateContracts();
      await load();
      if (verify) await runVerify();
    } catch (e) {
      setRebalanceNote((e as Error).message);
    } finally {
      setRebalanceBusy(false);
    }
  }, [id, revalidateContracts, load, verify, runVerify]);


  useEffect(() => {
    void load();
    void loadForeshadows();
    void loadContracts();
  }, [load, loadForeshadows, loadContracts]);

  async function runVerify() {
    setVerifyBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/outline/verify`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: VerifyView; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "核验失败");
      setVerify(json.data);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setVerifyBusy(false);
    }
  }

  // 一键生成卷纲：后台按卷号顺序一卷一卷生成，页面只负责起任务和显示进度
  const [vbBusy, setVbBusy] = useState(false);
  const [vbNote, setVbNote] = useState("");
  const [vbCount, setVbCount] = useState(0);

  async function startVolumeBatch() {
    setVbBusy(true);
    setVbNote("正在提交…");
    try {
      const res = await fetch(`/api/projects/${id}/outline/volumes/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(vbCount > 0 ? { count: vbCount } : {}),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { taskId: string; plan: number[] };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "启动失败");
      setVbNote(`已开始：第 ${json.data.plan[0]}–${json.data.plan[json.data.plan.length - 1]} 卷，共 ${json.data.plan.length} 卷`);
      await followVolumeBatch(json.data.taskId);
    } catch (e) {
      setVbNote("");
      setError((e as Error).message);
    } finally {
      setVbBusy(false);
    }
  }

  async function followVolumeBatch(taskId: string) {
    for (let i = 0; i < 2000; i++) {
      const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { active: TaskRow[]; recent: TaskRow[] };
      };
      const task = [...(json.data?.active ?? []), ...(json.data?.recent ?? [])].find((t) => t.id === taskId);
      if (task) {
        if (task.progress?.message) setVbNote(task.progress.message);
        if (task.status !== "queued" && task.status !== "running") {
          if (task.status === "failed") throw new Error(task.error?.message ?? "生成失败");
          await load();
          if (verify) await runVerify();
          setVbNote(task.status === "cancelled" ? "已停止" : (task.progress?.message ?? "完成"));
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error("任务超时，未拿到结果");
  }

  async function stopVolumeBatch() {
    try {
      await fetch(`/api/projects/${id}/outline/volumes/batch`, { method: "DELETE" });
      setVbNote("正在停止…");
    } catch {
      /* 取消失败就等它自己结束 */
    }
  }

  // 一键检测偏差：只读，按「能不能自动修」把每卷偏差分类
  interface DetectVolume {
    volumeIdx: number;
    ok: boolean;
    checked: number;
    issues: { level: string; code: string; message: string }[];
    fixable: number;
    skipped: number;
    regenerate: number;
  }
  interface DetectView {
    volumes: DetectVolume[];
    summary: {
      volumes: number;
      dirty: number;
      fixableIssues: number;
      fixableVolumes: number;
      skippedIssues: number;
      regenerateIssues: number;
      regenerateVolumes: number;
      issueCount: number;
    };
  }
  const [detect, setDetect] = useState<DetectView | null>(null);
  const [detectBusy, setDetectBusy] = useState(false);
  async function detectDeviations() {
    setDetectBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/projects/${id}/outline/volumes/detect`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: DetectView; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "检测失败");
      setDetect(json.data);
      const s2 = json.data.summary;
      setVbNote(
        s2.dirty === 0
          ? `检测完成：${s2.volumes} 卷都没有偏差`
          : `检测完成：${s2.dirty}/${s2.volumes} 卷有偏差，共 ${s2.issueCount} 处（可自动修 ${s2.fixableIssues} 处 / 需重新生成 ${s2.regenerateIssues} 处）`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDetectBusy(false);
    }
  }

  // 一键修复偏差：只做程序能确定改对的那几类（补伏笔操作、对齐卷初数值、补支线）
  const [vfBusy, setVfBusy] = useState(false);
  const [fixResult, setFixResult] = useState<
    { fixed: number; opsAdded: number; numbersAligned: number; numbersSkipped: number; threadsAdded: number; detailSynced: number; remaining: number; details: { volumeIdx: number; changes: string[] }[]; notes: { volumeIdx: number; message: string }[] } | null
  >(null);
  async function fixVolumeIssues(force = false) {
    setVfBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/projects/${id}/outline/volumes/fix`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(force ? { forceNumbers: true } : {}),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          fixed: number;
          opsAdded: number;
          numbersAligned: number;
          numbersSkipped: number;
          threadsAdded: number;
          detailSynced: number;
          remaining: number;
          details: { volumeIdx: number; changes: string[] }[];
          notes: { volumeIdx: number; message: string }[];
        };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "修复失败");
      const d = json.data;
      setFixResult(d);
      await load();
      if (verify) await runVerify();
      if (detect) await detectDeviations();
      setVbNote(
        d.fixed === 0
          ? d.numbersSkipped > 0
            ? `没有自动改动：${d.numbersSkipped} 项数值差太多，按保护规则没动（见下方明细）`
            : "没有可自动修的偏差（剩下的需要重新生成该卷）"
          : `已修 ${d.fixed} 卷：补伏笔操作 ${d.opsAdded} 条、对齐卷初数值 ${d.numbersAligned} 项、补支线 ${d.threadsAdded} 条${d.detailSynced > 0 ? `、卷详情按契约回写 ${d.detailSynced} 卷` : ""}；还剩 ${d.remaining} 卷有偏差`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setVfBusy(false);
    }
  }

  async function generate() {
    if ((outline?.volumes.length ?? 0) > 0) {
      const ok = await dialogConfirm(
        "重新生成全书大纲会清空现有卷纲和卷骨架，之后需要逐卷重新生成卷纲。确定继续？",
      );
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    setIssues([]);
    try {
      const res = await fetch(`/api/projects/${id}/outline`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { state: OutlineState; issues: { level: string; message: string }[] };
        error?: { message: string };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "生成失败");
      if (json.data) {
        setOutline(json.data.state);
        setIssues(json.data.issues);
        if (verify) await runVerify();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const vols = outline?.volumes ?? [];
  const detailCount = vols.filter((v) => v.hasDetail).length;
  const missingVolumes = vols.filter((v) => !v.hasDetail);
  const missing = vols.filter((v) => !v.hasDetail);
  const single = vols.length === 1 ? vols[0] : null;
  const singleDetail = single
    ? (outline?.volumeOutlines.find((d) => d.volumeIdx === single.idx) ?? null)
    : null;
  const firstMissing = missing[0];
  const book = outline?.book;
  const FS_LABEL: Record<string, string> = {
    planned: "未埋",
    planted: "已埋",
    developing: "推进中",
    due_soon: "临近回收",
    paid_off: "已回收",
    overdue: "已逾期",
    abandoned: "已放弃",
  };

  return (
    <>
      <PageHeader
        back={{ href: `/projects/${id}`, label: "工作台" }}
        kicker="骨架 · 全书"
        title={
          <>
            全书大纲
            {title ? <span className="ml-2 align-middle text-h3 font-normal text-muted">{title}</span> : null}
          </>
        }
        desc="书级内容：一句话故事、主题、三幕、卷骨架、伏笔计划。单卷细节在每卷单独生成「卷纲」，不再和全书大纲混在一起。"
        actions={
          <>
            <button className="btn-secondary" onClick={runVerify} disabled={verifyBusy || loading}>
              {verifyBusy ? "核验中…" : "核验全书大纲"}
            </button>
            <button className="btn-primary" onClick={generate} disabled={busy || loading}>
              {busy
                ? "生成中…"
                : vols.length
                  ? vols.length === 1
                    ? "重新生成全书大纲 + 卷纲"
                    : "重新生成全书大纲"
                  : "生成全书大纲"}
            </button>
          </>
        }
      />

      {error && (
        <div className="mt-5 rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-small text-danger">
          {error}
        </div>
      )}

      {verify && (
        <div
          className={`mt-5 rounded-xl border px-4 py-3 ${
            verify.summary.ok
              ? "border-ok/40 bg-ok/10"
              : verify.summary.bookError + verify.summary.volumeError + verify.summary.chapterError > 0
                ? "border-danger/40 bg-danger/10"
                : "border-warn/40 bg-warn/10"
          }`}
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-micro">
            <span className={`font-medium ${verify.summary.ok ? "text-ok" : "text-ink"}`}>
              {verify.summary.ok ? "✓ 三层都对齐了" : "核验结果"}
            </span>
            <span className="tabular-nums text-muted">
              总纲 {verify.summary.bookError} 错 / {verify.summary.bookWarn} 警
            </span>
            <span className="tabular-nums text-muted">
              卷纲 {verify.summary.volumes} 卷，{verify.summary.volumeWarn} 卷有偏差
            </span>
            <span className="tabular-nums text-muted">
              章纲 {verify.summary.chapters} 章，{verify.summary.chapterWarn} 章待留意
            </span>
          </div>
          {verify.book.length > 0 && (
            <ul className="mt-2 space-y-1 text-micro">
              {verify.book.slice(0, 6).map((i, k) => (
                <li key={k} className={i.level === "error" ? "text-danger" : "text-warn"}>
                  · {i.message}
                </li>
              ))}
            </ul>
          )}
          {verify.chapters.length > 0 && (
            <ul className="mt-2 space-y-1 text-micro">
              {verify.chapters
                .filter((c) => !c.ok)
                .slice(0, 6)
                .map((c) => (
                  <li key={c.chapterIdx} className="text-warn">
                    · 第 {c.chapterIdx} 章：{c.issues[0]?.message ?? "有待留意的问题"}
                    {c.issues.length > 1 ? `（还有 ${c.issues.length - 1} 条）` : ""}
                  </li>
                ))}
            </ul>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Link href={`/projects/${id}/chapters`} className="btn-quiet btn-sm">
              去章纲页看逐章原因
            </Link>
            <button className="btn-quiet btn-sm" onClick={runVerify} disabled={verifyBusy}>
              重新核验
            </button>
          </div>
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

      {outline?.legacy && (
        <div className="mt-2 rounded-lg border border-warn/40 bg-warn/10 px-4 py-2.5 text-small text-warn">
          当前是旧版「全书 + 卷纲」合并数据。重新生成后会拆成独立的全书大纲与逐卷卷纲；现有卷数据已按旧版展示。
        </div>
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
      ) : vols.length === 0 ? (
        <Panel className="mt-5" bodyClass="p-0">
          <EmptyState
            title="还没有全书大纲"
            desc="先生成全书大纲：它会给出三幕、卷骨架和伏笔计划；之后逐卷生成卷纲。"
          />
        </Panel>
      ) : (
        <div className="mt-5 space-y-5">
          {book && (
            <Panel
              title="书级大纲"
              desc={book.generatedAt ? `生成于 ${new Date(book.generatedAt).toLocaleString("zh-CN")}` : undefined}
            >
              <p className="prose-body border-l-2 border-primary/50 pl-4">
                {book.logline || "（旧版大纲没有一句话故事，重新生成后补全）"}
              </p>
              <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-micro text-faint">
                {book.theme && (
                  <span>
                    主题：<span className="text-ink2">{book.theme}</span>
                  </span>
                )}
                {book.ending && (
                  <span>
                    结局方向：<span className="text-ink2">{book.ending}</span>
                  </span>
                )}
              </div>

              {book.acts.length > 0 ? (
                <div className="mt-5 grid gap-4 md:grid-cols-3">
                  {book.acts.map((a, i) => (
                    <div key={`${a.name}-${i}`} className="inset p-4">
                      <div className="flex items-baseline gap-2">
                        <span className="text-2xs font-medium tabular-nums text-primary">{i + 1}</span>
                        <h3 className="text-h3 font-semibold text-ink">{a.name}</h3>
                      </div>
                      <p className="mt-2 text-small leading-relaxed text-muted">目标：{a.goal}</p>
                      <p className="mt-2 border-l-2 border-accent/40 pl-3 text-small leading-relaxed text-accent/90">
                        转折：{a.turn}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-5 rounded-lg border border-line bg-surface2 px-4 py-3 text-small text-muted">
                  旧版大纲没有独立的三幕结构。重新生成全书大纲后会补全。
                </p>
              )}

              {book.detail ? (
                <div className="mt-5 space-y-4">
                  <div className="grid gap-4 md:grid-cols-2">
                    <OutlineField label="读者承诺" value={book.detail.readerPromise || "—"} />
                    <OutlineField label="贯穿全书的核心冲突" value={book.detail.coreConflict || "—"} />
                    <OutlineField label="主角弧（起点 → 终点）" value={book.detail.protagonistArc || "—"} />
                    <OutlineField label="世界赌注（失败会怎样）" value={book.detail.worldStakes || "—"} />
                    <OutlineField label="情感线" value={book.detail.emotionalLine || "—"} />
                    <OutlineField label="开篇承诺（前三章）" value={book.detail.openingPromise || "—"} />
                  </div>

                  <div className="grid gap-4 md:grid-cols-3">
                    <OutlineField label="全书中点" value={book.detail.midpoint || "—"} />
                    <OutlineField label="全书高潮" value={book.detail.climax || "—"} accent />
                    <OutlineField label="主角最低谷" value={book.detail.darkNight || "—"} />
                  </div>

                  <details className="inset p-4" open>
                    <summary className="cursor-pointer select-none text-small font-medium text-ink">
                      角色弧 / 势力 / 支线 / 转折点 / 力量推进 / 节奏计划
                    </summary>
                    <div className="mt-4 grid gap-5 md:grid-cols-2">
                      <div>
                        <div className="text-2xs text-faint">角色弧</div>
                        {book.detail.characterArcs.length === 0 ? (
                          <p className="mt-1.5 text-micro text-faint">未列出</p>
                        ) : (
                          <ul className="mt-1.5 space-y-1.5">
                            {book.detail.characterArcs.map((c) => (
                              <li key={c.name} className="text-micro leading-relaxed text-muted">
                                <span className="text-ink">{c.name}</span>（{c.role}）：想要 {c.want}｜缺陷 {c.flaw}｜
                                {c.arc}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="text-2xs text-faint">势力</div>
                        {book.detail.factions.length === 0 ? (
                          <p className="mt-1.5 text-micro text-faint">未列出</p>
                        ) : (
                          <ul className="mt-1.5 space-y-1.5">
                            {book.detail.factions.map((f) => (
                              <li key={f.name} className="text-micro leading-relaxed text-muted">
                                <span className="text-ink">{f.name}</span>：目标 {f.goal}｜资源 {f.resource}｜冲突{" "}
                                {f.conflict}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="text-2xs text-faint">支线</div>
                        {book.detail.subplots.length === 0 ? (
                          <p className="mt-1.5 text-micro text-faint">未列出</p>
                        ) : (
                          <ul className="mt-1.5 space-y-1.5">
                            {book.detail.subplots.map((s) => (
                              <li key={s.name} className="text-micro leading-relaxed text-muted">
                                <span className="text-ink">{s.name}</span>：{s.setup} → {s.payoff}
                                {s.volumes?.length ? `（卷 ${s.volumes.join("、")}）` : ""}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="text-2xs text-faint">转折点</div>
                        {book.detail.turningPoints.length === 0 ? (
                          <p className="mt-1.5 text-micro text-faint">未列出</p>
                        ) : (
                          <ul className="mt-1.5 space-y-1.5">
                            {book.detail.turningPoints.map((t, i) => (
                              <li key={`${t.volumeIdx}-${i}`} className="text-micro leading-relaxed text-muted">
                                第 {t.volumeIdx} 卷：<span className="text-ink">{t.event}</span> → {t.impact}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="text-2xs text-faint">力量 / 资源推进</div>
                        {book.detail.powerProgression.length === 0 ? (
                          <p className="mt-1.5 text-micro text-faint">未列出</p>
                        ) : (
                          <ul className="mt-1.5 space-y-1.5">
                            {book.detail.powerProgression.map((p, i) => (
                              <li key={`${p.volumeIdx}-${i}`} className="text-micro leading-relaxed text-muted">
                                第 {p.volumeIdx} 卷：获得 <span className="text-ink">{p.gain}</span>｜代价 {p.cost}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="text-2xs text-faint">节奏计划</div>
                        {book.detail.pacingPlan.length === 0 ? (
                          <p className="mt-1.5 text-micro text-faint">未列出</p>
                        ) : (
                          <ul className="mt-1.5 space-y-1.5">
                            {book.detail.pacingPlan.map((p, i) => (
                              <li key={`${p.volumeIdx}-${i}`} className="text-micro leading-relaxed text-muted">
                                第 {p.volumeIdx} 卷·{p.pace}：{p.note}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                    {book.detail.taboos.length > 0 && (
                      <div className="mt-4 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3">
                        <div className="text-2xs text-warn">全书禁忌</div>
                        <p className="mt-1 text-small leading-relaxed text-warn">{book.detail.taboos.join("；")}</p>
                      </div>
                    )}
                  </details>
                </div>
              ) : (
                <p className="mt-5 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-small text-warn">
                  旧版大纲没有详细书级契约（读者承诺、主角弧、支线等）。重新生成全书大纲后会补全。
                </p>
              )}
            </Panel>
          )}

          <section id="volumes" className="scroll-mt-6">
            <Panel
              title="卷骨架"
              desc={`全书共 ${vols.length} 卷，覆盖 1–${vols[vols.length - 1]?.toChapter ?? 0} 章 / 目标 ${target} 章。单卷细节在「卷纲」里生成。`}
              actions={
                <>
                  {alignment && alignment.summary.volumes > 0 && (
                    <span
                      className={
                        alignment.summary.error > 0
                          ? "badge-danger"
                          : alignment.summary.warn > 0
                            ? "badge-warn"
                            : "badge-ok"
                      }
                    >
                      与总纲偏差 {alignment.summary.warn + alignment.summary.error} 卷
                    </span>
                  )}
                  <span className="badge-muted tabular-nums">
                    卷纲 {detailCount}/{vols.length}
                  </span>
                </>
              }
            >
              <div>
                <div className="flex items-baseline justify-between text-micro">
                  <span className="text-faint">卷纲进度</span>
                  <span className="tabular-nums text-muted">
                    {detailCount}/{vols.length} 卷
                  </span>
                </div>
                <div className="mt-2">
                  <ProgressBar
                    value={vols.length ? Math.round((detailCount / vols.length) * 100) : 0}
                    tone={detailCount === vols.length ? "ok" : "primary"}
                  />
                </div>
              </div>

              <div className="inset mt-4 flex flex-wrap items-center gap-2 p-3">
                <span className="text-micro text-muted">缺 {missingVolumes.length} 卷卷纲</span>
                <select
                  className="input h-7 w-[190px] text-micro"
                  value={vbCount}
                  onChange={(e) => setVbCount(Number(e.target.value))}
                  disabled={vbBusy}
                  aria-label="本次生成的卷数"
                >
                  <option value={0}>本次全部（{missingVolumes.length} 卷）</option>
                  <option value={1}>本次 1 卷</option>
                  <option value={3}>本次 3 卷</option>
                  <option value={5}>本次 5 卷</option>
                </select>
                {vbBusy ? (
                  <button className="btn-secondary btn-sm" onClick={stopVolumeBatch}>
                    停止
                  </button>
                ) : (
                  <button
                    className="btn-primary btn-sm"
                    onClick={startVolumeBatch}
                    disabled={missingVolumes.length === 0 || loading}
                    title="按卷号顺序一卷一卷生成，不会一次全跑"
                  >
                    一键生成卷纲
                  </button>
                )}
                <button
                  className="btn-secondary btn-sm"
                  onClick={detectDeviations}
                  disabled={detectBusy || loading}
                  title="只读检测：列出每卷偏差，并按「能否自动修」分类"
                >
                  {detectBusy ? "检测中…" : "一键检测偏差"}
                </button>
                <button
                  className="btn-secondary btn-sm"
                  onClick={() => void fixVolumeIssues(false)}
                  disabled={vfBusy || loading}
                  title="补伏笔操作、对齐卷初数值、补登记总纲点名的支线；转折点与叙事衔接需要重新生成"
                >
                  {vfBusy ? "修复中…" : "一键修复偏差"}
                </button>
                <span className="min-w-0 flex-1 text-micro text-faint">
                  {vbNote || "按卷号顺序逐卷生成；每卷会先对齐总纲，再把偏差一起修"}
                </span>
              </div>

              {detect && detect.summary.dirty > 0 && (
                <div className="mt-3 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-micro text-warn">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <b className="font-medium">
                      {detect.summary.dirty}/{detect.summary.volumes} 卷有偏差 · 共 {detect.summary.issueCount} 处
                    </b>
                    <span className="tabular-nums">
                      现在能修 {detect.summary.fixableIssues} 处（{detect.summary.fixableVolumes} 卷）
                      {detect.summary.skippedIssues > 0 ? ` · 差太多不敢修 ${detect.summary.skippedIssues} 处` : ""} ·
                      需重新生成 {detect.summary.regenerateIssues} 处（{detect.summary.regenerateVolumes} 卷）
                    </span>
                  </div>
                  <ul className="mt-2 space-y-1">
                    {detect.volumes
                      .filter((v) => v.issues.length > 0)
                      .slice(0, 8)
                      .map((v) => (
                        <li key={`d-${v.volumeIdx}`} className="leading-relaxed">
                          · 第 {v.volumeIdx} 卷：现在能修 {v.fixable} 处
                          {v.skipped > 0 ? `、差太多不敢修 ${v.skipped} 处` : ""}、需重新生成 {v.regenerate} 处 ——{" "}
                          {v.issues[0]?.message}
                        </li>
                      ))}
                    {detect.volumes.filter((v) => v.issues.length > 0).length > 8 && (
                      <li>…还有 {detect.volumes.filter((v) => v.issues.length > 0).length - 8} 卷</li>
                    )}
                  </ul>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button className="btn-secondary btn-sm" onClick={() => void fixVolumeIssues(false)} disabled={vfBusy}>
                      {vfBusy ? "修复中…" : "把能修的修掉"}
                    </button>
                    <button className="btn-quiet btn-sm" onClick={() => setDetect(null)}>
                      关闭
                    </button>
                  </div>
                </div>
              )}

              {fixResult && (
                <div className="mt-3 rounded-lg border border-line bg-surface2 px-4 py-3 text-micro">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <b className="font-medium text-ink">
                      {fixResult.fixed === 0
                        ? "本次没有自动改动"
                        : `已修 ${fixResult.fixed} 卷：补伏笔操作 ${fixResult.opsAdded} 条、对齐卷初数值 ${fixResult.numbersAligned} 项、补支线 ${fixResult.threadsAdded} 条${fixResult.detailSynced > 0 ? `、卷详情按契约回写 ${fixResult.detailSynced} 卷` : ""}`}
                    </b>
                    <span className="tabular-nums text-muted">还剩 {fixResult.remaining} 卷有偏差</span>
                    <button className="btn-quiet btn-sm" onClick={() => setFixResult(null)}>
                      关闭
                    </button>
                  </div>
                  {fixResult.details.length > 0 && (
                    <ul className="mt-2 space-y-1 text-muted">
                      {fixResult.details.slice(0, 6).map((d) => (
                        <li key={`fx-${d.volumeIdx}`}>
                          · 第 {d.volumeIdx} 卷：{d.changes.slice(0, 4).join("；")}
                          {d.changes.length > 4 ? "…" : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                  {fixResult.numbersSkipped > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span className="text-warn">有 {fixResult.numbersSkipped} 项数值差太多，按保护规则没动。</span>
                      <button
                        className="btn-secondary btn-sm"
                        onClick={() => void fixVolumeIssues(true)}
                        disabled={vfBusy}
                        title="明知上一卷卷末可能是错的，仍然把本卷卷初改成那个值"
                      >
                        强制对齐这 {fixResult.numbersSkipped} 项
                      </button>
                    </div>
                  )}
                  {fixResult.notes.length > 0 && (
                    <ul className="mt-2 space-y-1 text-warn">
                      {fixResult.notes.slice(0, 6).map((n, k) => (
                        <li key={`fn-${k}`}>
                          · 第 {n.volumeIdx} 卷：{n.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  {fixResult.fixed === 0 && fixResult.notes.length === 0 && (
                    <p className="mt-2 text-muted">剩下的偏差属于「转折点对不上 / 卷间叙事衔接」，只能重新生成对应卷。</p>
                  )}
                </div>
              )}

              <ul className="mt-4 space-y-3">
                {vols.map((v) => (
                  <li key={v.idx} className="inset p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                          <h3 className="text-h3 font-semibold text-ink">
                            第 <span className="tabular-nums">{v.idx}</span> 卷《{v.title}》
                          </h3>
                          <span className="text-micro tabular-nums text-faint">
                            {v.fromChapter}–{v.toChapter} 章 · {v.toChapter - v.fromChapter + 1} 章
                          </span>
                          <span className={v.hasDetail ? "badge-ok" : "badge-warn"}>
                            {v.detailStatus === "legacy"
                              ? "旧版卷纲"
                              : v.hasDetail
                                ? v.detailStatus === "needs_review"
                                  ? "待审阅"
                                  : v.detailStatus === "done"
                                    ? "已完成"
                                    : "卷纲已生成"
                                : "待写卷纲"}
                          </span>
                        </div>
                        <p className="mt-1.5 text-small leading-relaxed text-muted">骨架目标：{v.goal}</p>
                        {(() => {
                          const a = alignment?.volumes.find((x) => x.volumeIdx === v.idx);
                          if (!a || a.issues.length === 0) return null;
                          return (
                            <ul className="mt-2 space-y-1">
                              {a.issues.slice(0, 3).map((i, k) => (
                                <li
                                  key={`${v.idx}-${k}`}
                                  className={`text-micro leading-relaxed ${i.level === "error" ? "text-danger" : "text-warn"}`}
                                >
                                  · {i.message}
                                </li>
                              ))}
                              {a.issues.length > 3 && (
                                <li className="text-micro text-faint">…还有 {a.issues.length - 3} 条，点「查看卷纲」</li>
                              )}
                            </ul>
                          );
                        })()}
                      </div>
                      <Link
                        href={`/projects/${id}/outline/volume/${v.idx}`}
                        className="btn-secondary btn-sm shrink-0"
                      >
                        {v.hasDetail ? "查看卷纲" : "生成卷纲"}
                        <span aria-hidden="true">→</span>
                      </Link>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          </section>

          {single && singleDetail && (
            <Panel
              title="第 1 卷卷纲"
              actions={
                <Link href={`/projects/${id}/outline/volume/1`} className="btn-quiet btn-sm">
                  单独打开
                  <span aria-hidden="true">→</span>
                </Link>
              }
            >
              <VolumeDetail detail={singleDetail} />
            </Panel>
          )}

          {outline && outline.foreshadows.length > 0 && (
            <Panel
              title={`伏笔计划（${outline.foreshadows.length} 条）`}
              desc="规则：同一时间未解不超过 3 条；小钩子 3 章内收，中钩子一卷内收。"
              bodyClass="p-0"
            >
              <ul className="divide-y divide-line">
                {outline.foreshadows.map((f) => (
                  <li key={f.key} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-2.5">
                    <span className="w-40 shrink-0 truncate text-small text-ink">{f.key}</span>
                    <span className="text-micro tabular-nums text-muted">
                      埋 第 {f.plantAt} 章 → 收 第 {f.dueAt} 章
                    </span>
                    {f.note && <span className="min-w-0 flex-1 truncate text-micro text-faint">{f.note}</span>}
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          {contracts.length > 0 && (
            <Panel
              title="设定契约（生成时约束，不再事后补）"
              desc="全书 → 卷 → 章三层契约：数值区间、阶位阶梯、倒计时、关键物品状态。检测页按契约核对；标红的层请回去重生成。"
              actions={
                <>
                  <button className="btn-secondary btn-sm" disabled={contractsBusy} onClick={() => void revalidateContracts()}>
                    {contractsBusy ? "校验中…" : "按当前大纲重新校验"}
                  </button>
                  <button
                    className="btn-primary btn-sm"
                    disabled={rebalanceBusy || contractsBusy}
                    onClick={() => void rebalanceChain()}
                    title="按顺序重算：卷初 = 上一卷卷末，卷末 = 卷初 + 收入 − 支出；章纲里的每章数值也按同一张计划推平，并夹进全书上下限"
                  >
                    {rebalanceBusy ? "重算中…" : "一键重算数值链（含章纲）"}
                  </button>
                </>
              }
              bodyClass="p-0"
            >
              {rebalanceNote ? (
                <p className="border-b border-line px-5 py-2.5 text-micro text-muted">{rebalanceNote}</p>
              ) : null}
              <ul className="divide-y divide-line">
                {contracts.map((c) => {
                  const label =
                    c.scope === "book" ? "全书" : c.scope === "volume" ? `第 ${c.refIdx} 卷` : `第 ${c.refIdx} 章`;
                  return (
                    <li
                      key={`${c.scope}-${c.refIdx}`}
                      className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2.5"
                    >
                      <span className="w-20 shrink-0 text-micro tabular-nums text-faint">{label}</span>
                      <span className={c.status === "ok" ? "badge-ok" : c.status === "stale" ? "badge-warn" : "badge-danger"}>
                        {c.status === "ok" ? "已约束" : c.status === "stale" ? "待重算" : "有校验错误"}
                      </span>
                      {c.errors.length > 0 && (
                        <span className="min-w-0 flex-1 text-micro text-danger/80">{c.errors.slice(0, 3).join("；")}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Panel>
          )}

          {fsRows.length > 0 && (
            <Panel
              title="伏笔状态（登记表）"
              desc="正文已回收但状态没更新时，全文检测会误报「到期未回收」。这里手动标记后，检测页的「重算本地检查」会重新计算。"
              bodyClass="p-0"
            >
              <ul className="divide-y divide-line">
                {fsRows.map((f) => (
                  <li key={f.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-2.5">
                    <span className="w-40 shrink-0 truncate text-small text-ink">{f.key}</span>
                    <span
                      className={
                        f.status === "paid_off"
                          ? "badge-ok"
                          : f.status === "abandoned"
                            ? "badge-muted"
                            : f.status === "overdue"
                              ? "badge-danger"
                              : "badge-warn"
                      }
                    >
                      {FS_LABEL[f.status] ?? f.status}
                    </span>
                    <span className="text-micro tabular-nums text-faint">
                      埋 第 {f.due_chapter ?? "?"} 章前
                      {f.payoff_chapter ? ` · 收 第 ${f.payoff_chapter} 章` : ""}
                    </span>
                    <span className="ml-auto flex items-center gap-1">
                      {f.status !== "paid_off" && (
                        <button
                          className="btn-quiet btn-sm"
                          disabled={fsBusy === f.key}
                          onClick={() => void markForeshadow(f.key, "paid_off")}
                        >
                          标为已回收
                        </button>
                      )}
                      {f.status !== "abandoned" && (
                        <button
                          className="btn-quiet btn-sm"
                          disabled={fsBusy === f.key}
                          onClick={() => void markForeshadow(f.key, "abandoned")}
                        >
                          放弃
                        </button>
                      )}
                      {f.status !== "planned" && (
                        <button
                          className="btn-quiet btn-sm"
                          disabled={fsBusy === f.key}
                          onClick={() => void markForeshadow(f.key, "planned")}
                        >
                          恢复未收
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <div className="inset flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
            <span className="text-small text-muted">
              {missing.length === 0
                ? "所有卷的卷纲都已生成，下一步可以把卷拆成章纲"
                : `还有 ${missing.length} 卷没有卷纲，先补齐再排章纲`}
            </span>
            {missing.length === 0 ? (
              <Link href={`/projects/${id}/chapters`} className="btn-secondary btn-sm">
                去排章纲
                <span aria-hidden="true">→</span>
              </Link>
            ) : (
              <Link href={`/projects/${id}/outline/volume/${firstMissing?.idx ?? 1}`} className="btn-secondary btn-sm">
                去写第 {firstMissing?.idx ?? 1} 卷卷纲
                <span aria-hidden="true">→</span>
              </Link>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/** 书级大纲里的单条信息块（surface2 内嵌，不叠边框） */
function OutlineField({ label, value, accent = false }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className={accent ? "inset border-accent/30 bg-accent/5 p-4" : "inset p-4"}>
      <div className={accent ? "text-2xs text-accent" : "text-2xs text-faint"}>{label}</div>
      <p className="mt-1.5 text-small leading-relaxed text-ink">{value || "—"}</p>
    </div>
  );
}
