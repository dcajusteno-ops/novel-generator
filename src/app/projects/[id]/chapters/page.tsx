"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";
import { EmptyState, PageHeader, Panel, ProgressBar, Stat } from "@/components/ui/primitives";

import Link from "next/link";
import { useParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ChapterPreview } from "../chapter-preview";
import { waitTask } from "../wait-task";

/** 与 src/core/goals/store.ts 的 WordsMode 一致（客户端单独声明，避免把服务端模块打进 bundle） */
type WordsMode = "soft" | "cap";

interface Item {
  chapterIdx: number;
  volumeIdx: number;
  source: string;
  status: string;
  goal: string;
  hookType: string | null;
  hookText: string | null;
  hasPayoff: boolean;
  generatedAt: number | null;
  scenes: string[];
  cast: string[];
  conflict: string | null;
  infoGain: string | null;
  continuityAnchor: string | null;
  wordBudget: number;
  payoffType: string | null;
  wordCount: number;
  settleStatus: string | null;
  isFinale: boolean;
}
interface AlignIssue {
  level: "error" | "warn" | "info";
  code: string;
  message: string;
  chapterIdx: number;
}
interface ChaptersAlignment {
  chapters: { chapterIdx: number; ok: boolean; issues: AlignIssue[] }[];
  summary: { chapters: number; warn: number; error: number };
}
interface State {
  total: number;
  planned: number;
  finale: { from: number; to: number; written: boolean } | null;
  volumes: { idx: number; title: string; from: number; to: number }[];
  items: Item[];
}

interface TaskView {
  id: string;
  stage: string;
  scopeKey?: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled" | string;
  progress: {
    message?: string;
    current?: number;
    chars?: number;
    done?: number;
    total?: number;
    overallDone?: number;
    target?: number;
    wordTarget?: number;
    liveText?: string;
    phase?: string;
    elapsedMs?: number;
    etaMs?: number;
  };
  updatedAt?: number;
  liveText?: string;
  error?: { message: string };
  /** 任务完成时的返回值：autopilot 用它给出停止原因（target/words/empty/blocked/cancelled） */
  result?: {
    reason?: string;
    written?: number[];
    outlines?: number;
    words?: number;
    finale?: { planned: number; done: boolean; note: string } | null;
  } | null;
}

interface TasksData {
  active: TaskView[];
  recent: TaskView[];
}

/** 毫秒 → 「3 小时 12 分钟」这种粗粒度，进度条上够用 */
function fmtDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 1) return "不到 1 分钟";
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

/** 章节状态：中文 + 徽标配色，别在行里直出英文状态 */
const STATUS_META: Record<string, { label: string; cls: string }> = {
  planned: { label: "待写", cls: "badge-muted" },
  pending_text: { label: "待写", cls: "badge-muted" },
  derived: { label: "已完成", cls: "badge-ok" },
  needs_resync: { label: "待审阅", cls: "badge-warn" },
  confirmed: { label: "已完成", cls: "badge-ok" },
};

/** 没落字的章按章纲状态；已落字算完成；章末结算未对平的要审阅 */
function chapterStatus(c: Item): { label: string; cls: string } {
  if (c.settleStatus === "unresolved") return { label: "待审阅", cls: "badge-warn" };
  if (c.wordCount > 300) return { label: "已完成", cls: "badge-ok" };
  return STATUS_META[c.status] ?? { label: "待写", cls: "badge-muted" };
}

function shortTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 自动匹配下一段要排的章：从第 4 章起找第一个缺口，并按当前卷的结尾切批 */
function nextRange(state: State): { from: number; to: number; volume?: State["volumes"][number] } {
  const existing = new Set(state.items.map((i) => i.chapterIdx));
  let start = 4;
  while (start <= state.total && existing.has(start)) start++;
  if (start > state.total) start = state.total;

  const volume =
    state.volumes.find((v) => start >= v.from && start <= v.to) ??
    state.volumes.find((v) => v.from >= start);
  const end = volume ? Math.min(volume.to, start + 9) : start + 9;
  return { from: start, to: Math.max(start, Math.min(state.total, end)), volume };
}

export default function ChaptersPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [state, setState] = useState<State | null>(null);
  const [alignment, setAlignment] = useState<ChaptersAlignment | null>(null);
  const [from, setFrom] = useState(4);
  const [to, setTo] = useState(13);
  const [busy, setBusy] = useState(false);
  const [fixBusy, setFixBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const [statsWords, setStatsWords] = useState<number | null>(null);
  const rangeTouched = useRef(false);

  // 一键生成正文
  const [bodyCount, setBodyCount] = useState(3);
  const [bodyBusy, setBodyBusy] = useState(false);
  const [settleBusy, setSettleBusy] = useState(false);
  const [settleNotice, setSettleNotice] = useState<string | null>(null);
  const [settlePending, setSettlePending] = useState(0);
  const [bodyIdx, setBodyIdx] = useState<number | null>(null);
  const [bodyChars, setBodyChars] = useState(0);
  const [bodyNotice, setBodyNotice] = useState<string | null>(null);
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [bodyLiveText, setBodyLiveText] = useState("");
  const liveRef = useRef<HTMLPreElement>(null);
  const liveFollow = useRef(true);
  const liveStreamOk = useRef(false);

  // 自动巡航
  const [autoUntil, setAutoUntil] = useState(0);
  const [autoWords, setAutoWords] = useState(0);
  /** 字数目标生效方式：soft=写满章节优先（只提示），cap=到数即停 */
  const [autoWordsMode, setAutoWordsMode] = useState<WordsMode>("soft");
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoNotice, setAutoNotice] = useState<string | null>(null);
  const [autoWarn, setAutoWarn] = useState<string | null>(null);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [autoCurrent, setAutoCurrent] = useState(0);
  const [autoOverall, setAutoOverall] = useState(0);
  const [autoPhase, setAutoPhase] = useState<string | null>(null);
  const [autoElapsed, setAutoElapsed] = useState(0);
  const [autoEta, setAutoEta] = useState(0);
  const [extendCount, setExtendCount] = useState(20);
  const [extendBusy, setExtendBusy] = useState(false);
  const [extendError, setExtendError] = useState<string | null>(null);
  const syncGuard = useRef({ done: 0, busy: false });
  const goalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/outline/chapters`, { cache: "no-store" });
    const json = (await res.json()) as {
      ok: boolean;
      data?: { state: State; alignment?: ChaptersAlignment };
      error?: { message: string };
    };
    if (json.ok && json.data) {
      setState(json.data.state);
      setAlignment(json.data.alignment ?? null);
      if (!rangeTouched.current) {
        const r = nextRange(json.data.state);
        setFrom(r.from);
        setTo(r.to);
      }
    } else setError(json.error?.message ?? "加载失败");
  }, [id]);

  const loadPending = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${id}/settle`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: { pending: unknown[] } };
      if (json.ok) setSettlePending((json.data?.pending ?? []).length);
    } catch {
      /* 计数失败不影响主流程 */
    }
  }, [id]);

  useEffect(() => {
    void load();
    void loadPending();
  }, [load, loadPending]);

  // 全书字数实时刷新（生成过程中每 5 秒更新）
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(`/api/projects/${id}/stats`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: { totalWords: number } };
        if (alive && json.ok && json.data) setStatsWords(json.data.totalWords);
      } catch {
        /* 忽略 */
      }
    };
    void tick();
    const timer = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);

  // 生成过程中兜底刷新章纲列表：即使错过了完成回调，也能在几秒内同步字数
  useEffect(() => {
    if (!bodyBusy && !autoBusy) return;
    const timer = setInterval(() => {
      if (syncGuard.current.busy) return;
      syncGuard.current.busy = true;
      void load().finally(() => {
        syncGuard.current.busy = false;
      });
    }, 4000);
    return () => clearInterval(timer);
  }, [bodyBusy, autoBusy, load]);

  // 轮询后台任务；离开页面不会中断，回来后重新接上。
  // 不再用固定 30 分钟上限：慢模型/长章写几十分钟很正常，按心跳新鲜度跟到真正结束为止。
  const waitForTask = useCallback(
    async (taskId: string, onTick: (t: TaskView) => void): Promise<TaskView> =>
      waitTask<TaskView>(id, taskId, onTick),
    [id],
  );

  const followOutlineTask = useCallback(
    async (taskId: string) => {
      setBusy(true);
      try {
        const final = await waitForTask(taskId, (t) => setNotice(t.progress.message ?? "章纲生成中…"));
        if (final.status === "failed") throw new Error(final.error?.message ?? "生成失败");
        rangeTouched.current = false;
        await load();
        setNotice(final.status === "cancelled" ? "已停止生成" : "章纲生成完成，已自动匹配下一段");
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [waitForTask, load],
  );

  /**
   * 每完成一章就刷新章纲列表。
   * 不能依赖 progress.message（下一次 setProgress 会立刻覆盖它），用累计完成章数判断。
   */
  function maybeSync(t: TaskView) {
    const done = t.progress.overallDone ?? t.progress.done ?? 0;
    // 分批任务每批结束时 done 会归零，归零时重置基准继续同步
    if (done < syncGuard.current.done) syncGuard.current.done = 0;
    if (done <= syncGuard.current.done) return;
    if (syncGuard.current.busy) return;
    syncGuard.current.done = done;
    syncGuard.current.busy = true;
    void load().finally(() => {
      syncGuard.current.busy = false;
    });
  }

  const followBodyTask = useCallback(
    async (taskId: string) => {
      syncGuard.current.done = 0;
      setBodyBusy(true);
      try {
        const final = await waitForTask(taskId, (t) => {
          if (t.progress.message) setBodyNotice(t.progress.message);
          if (t.progress.current) {
            setBodyIdx(t.progress.current);
            setBodyChars(t.progress.chars ?? 0);
          }
          if (!liveStreamOk.current && (t.liveText || t.progress.liveText)) {
            setBodyLiveText(t.liveText ?? t.progress.liveText ?? "");
          }
          maybeSync(t);
        });
        if (final.status === "failed") throw new Error(final.error?.message ?? "生成失败");
        setBodyNotice(final.status === "cancelled" ? "已停止，已写入的正文保留" : "一键生成结束，已刷新进度");
      } catch (e) {
        setBodyError((e as Error).message);
      } finally {
        setBodyBusy(false);
        setBodyIdx(null);
        setBodyLiveText("");
        await load();
      }
    },
    [waitForTask, load],
  );

  const followAutopilotTask = useCallback(
    async (taskId: string) => {
      syncGuard.current.done = 0;
      setAutoBusy(true);
      try {
        const final = await waitForTask(taskId, (t) => {
          if (t.progress.current) setAutoCurrent(t.progress.current);
          if (t.progress.overallDone !== undefined) setAutoOverall(t.progress.overallDone);
          // 旧任务没有 target 字段时从 scopeKey「目标-批次」里恢复
          const target = t.progress.target ?? Number((t.scopeKey ?? "").split("-")[0]);
          if (target > 0) setAutoUntil(target);
          if (t.progress.phase) setAutoPhase(t.progress.phase);
          if (t.progress.elapsedMs !== undefined) setAutoElapsed(t.progress.elapsedMs);
          if (t.progress.etaMs !== undefined) setAutoEta(t.progress.etaMs);
          if (t.progress.message) {
            const overall = t.progress.overallDone;
            setAutoNotice(overall !== undefined ? `${t.progress.message}（累计 ${overall} 章）` : t.progress.message);
          }
          maybeSync(t);
        });
        if (final.status === "failed") throw new Error(final.error?.message ?? "自动巡航失败");
        if (final.status === "cancelled") {
          setAutoNotice("自动巡航已停止（当前章已写入的内容保留）");
        } else {
          // 用任务返回值说明「为什么停了」，别再一律显示「自动巡航完成」
          const reason = final.result?.reason;
          const written = final.result?.written?.length ?? 0;
          const progressMsg = final.progress.message;
          const lastIdx = final.progress.current || autoCurrent;
          const totalWords = final.result?.words ?? 0;
          const wordTarget = final.progress.wordTarget ?? autoWords;
          const overWords =
            wordTarget > 0 && totalWords > wordTarget
              ? `，超出目标 ${(totalWords - wordTarget).toLocaleString("zh-CN")} 字`
              : "";
          if (reason === "blocked") {
            setAutoWarn(
              progressMsg ??
                "自动巡航已暂停：连续两章的硬性门禁未通过，继续写只会累积问题。请先打开这两章处理，再重新开始巡航。",
            );
          } else if (reason === "empty") {
            setAutoNotice(progressMsg ?? "自动巡航结束：没有需要继续写的章节");
          } else if (reason === "words") {
            const remains = lastIdx > 0 ? Math.max(0, autoUntil - lastIdx) : 0;
            setAutoNotice(
              `自动巡航结束：已达到全书目标字数${lastIdx ? `，停在第 ${lastIdx} 章` : ""}` +
                (remains > 0
                  ? `；还有 ${remains} 章没写，把「字数目标」下的模式切到「写满章节」再点开始就能补完`
                  : ""),
            );
          } else if (reason === "target") {
            const bookTotal = state?.total ?? 0;
            const stoppedAt = final.progress.target ?? autoUntil;
            const finale = final.result?.finale;
            const finaleText = finale
              ? finale.planned > 0
                ? `已自动补写 ${finale.planned} 章大结局并收尾（${finale.note}）`
                : `主线已经收束，没有再加章节（${finale.note}）`
              : "";
            setAutoNotice(
              `自动巡航完成：本次新增 ${written} 章，已写到目标第 ${stoppedAt} 章` +
                (finaleText ? `；${finaleText}` : "；还没做收官判定，重新点开始巡航会自动判断要不要补大结局") +
                (bookTotal > stoppedAt && !finale ? `；全书共 ${bookTotal} 章，想写完整本把「目标：写到第」改成 ${bookTotal} 再点开始` : "") +
                (totalWords > 0 ? `，全书约 ${totalWords.toLocaleString("zh-CN")} 字${overWords}` : ""),
            );
          } else {
            setAutoNotice(progressMsg ? `自动巡航完成：${progressMsg}` : "自动巡航完成");
          }
        }
      } catch (e) {
        setAutoError((e as Error).message);
      } finally {
        setAutoBusy(false);
        setAutoCurrent(0);
        setAutoPhase(null);
        setAutoElapsed(0);
        setAutoEta(0);
        await load();
      }
    },
    [waitForTask, load],
  );

  // 页面重新进入时，如果后台任务还在跑，直接接上进度
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: TasksData };
        if (!alive || !json.ok || !json.data) return;
        const fresh = (t: TaskView) =>
          (t.status === "running" || t.status === "queued") &&
          (!t.updatedAt || Date.now() - t.updatedAt < 120_000);
        const all = [...json.data.active, ...json.data.recent];
        const outline =
          json.data.active.find((t) => t.stage === "chapter.outline") ??
          json.data.recent.find((t) => t.stage === "chapter.outline" && fresh(t));
        if (outline) void followOutlineTask(outline.id);
        const body =
          json.data.active.find((t) => t.stage === "chapter") ??
          json.data.recent.find((t) => t.stage === "chapter" && fresh(t));
        if (body) void followBodyTask(body.id);
        const auto = all.find((t) => t.stage === "autopilot" && fresh(t));
        if (auto) void followAutopilotTask(auto.id);
      } catch {
        /* 没有任务就正常显示 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [id, followOutlineTask, followBodyTask, followAutopilotTask]);

  async function generate() {
    setBusy(true);
    setError(null);
    setNotice("已提交章纲生成任务…");
    try {
      const post = async (force: boolean) =>
        fetch(`/api/projects/${id}/outline/chapters`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ from, to, force }),
        });
      let res = await post(false);
      let json = (await res.json()) as {
        ok: boolean;
        data?: { taskId?: string; generated?: number; state?: State; alignment?: ChaptersAlignment };
        error?: { code: string; message: string };
      };
      if (!json.ok && json.error?.code === "CONTRACT_UNBALANCED") {
        const go = await dialogConfirm({
          title: "契约还没对平",
          message: `${json.error.message}\n\n仍要按当前契约生成章纲吗？先去「大纲」页重新生成该卷卷纲更稳。`,
          confirmText: "仍然生成",
          danger: true,
        });
        if (!go) {
          setNotice(null);
          setBusy(false);
          return;
        }
        res = await post(true);
        json = (await res.json()) as typeof json;
      }
      if (!json.ok) throw new Error(json.error?.message ?? "生成失败");
      if (json.data?.taskId) {
        await followOutlineTask(json.data.taskId);
      } else {
        if (json.data?.state) setState(json.data.state);
        if (json.data?.alignment) setAlignment(json.data.alignment);
        setNotice(`已生成 ${json.data?.generated ?? 0} 章`);
        setBusy(false);
      }
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  function applyAutoRange() {
    if (!state) return;
    const r = nextRange(state);
    rangeTouched.current = false;
    setFrom(r.from);
    setTo(r.to);
    setNotice(`已自动匹配第 ${r.from}–${r.to} 章${r.volume ? `（第 ${r.volume.idx} 卷《${r.volume.title}》）` : ""}`);
  }

  async function settleUnresolved() {
    if (settlePending <= 0) return;
    const go = await dialogConfirm({
      title: "开始章末结算",
      message: `对 ${settlePending} 章待结算正文执行章末结算？\n包含「上次未对平」和「从未结算」的章；每章最多 3 次模型调用，对不平会自动回滚并保持待处理。`,
      confirmText: "开始结算",
    });
    if (!go) return;
    setSettleBusy(true);
    setSettleNotice(null);
    setBodyError(null);
    try {
      const res = await fetch(`/api/projects/${id}/settle`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { taskId: string | null; total?: number };
        error?: { message: string };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "启动结算失败");
      if (!json.data?.taskId) {
        setSettleNotice("没有需要结算的章");
        await load();
        return;
      }
      const final = await waitForTask(json.data.taskId, () => {});
      if (final.status === "failed") throw new Error(final.error?.message ?? "结算失败");
      setSettleNotice(final.status === "cancelled" ? "已停止结算" : (final.progress?.message ?? "结算完成"));
      await load();
      await loadPending();
    } catch (e) {
      setBodyError((e as Error).message);
    } finally {
      setSettleBusy(false);
    }
  }

  async function generateBody() {
    setBodyBusy(true);
    setBodyError(null);
    setBodyNotice("已提交一键生成任务…");
    setBodyIdx(null);
    setBodyChars(0);
    setBodyLiveText("");
    liveFollow.current = true;
    liveStreamOk.current = false;
    try {
      const res = await fetch(`/api/projects/${id}/chapters/batch`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ count: bodyCount }),
      });
      if (!res.ok || !res.body) {
        const j = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
      }

      const ctype = res.headers.get("content-type") ?? "";
      if (!ctype.includes("text/event-stream")) {
        const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
        if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "提交失败");
        await followBodyTask(json.data.taskId);
        return;
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let acc = "";
      let followStarted = false;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let cut: number;
        while ((cut = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const ev = frame.split("\n").find((l) => l.startsWith("event:"))?.slice(6).trim();
          const dl = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!ev || !dl) continue;
          const p = JSON.parse(dl.slice(5).trim()) as Record<string, unknown>;

          if (ev === "meta") {
            const taskId = String(p.taskId ?? "");
            if (taskId && !followStarted) {
              followStarted = true;
              void followBodyTask(taskId);
            }
          } else if (ev === "delta") {
            acc += String(p.delta ?? "");
            liveStreamOk.current = true;
            setBodyLiveText(acc);
          } else if (ev === "snapshot") {
            if (!liveStreamOk.current) {
              acc = String(p.text ?? "");
              setBodyLiveText(acc);
            }
          } else if (ev === "error") {
            throw new Error(String(p.message ?? "生成失败"));
          } else if (ev === "end") {
            if (!followStarted) {
              setBodyNotice("一键生成结束");
              setBodyBusy(false);
            }
            return;
          }
        }
      }
    } catch (e) {
      setBodyError((e as Error).message);
      setBodyBusy(false);
    }
  }

  async function stopBody() {
    try {
      const res = await fetch(`/api/projects/${id}/chapters/batch`, { method: "DELETE" });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; data?: { cancelled?: boolean } } | null;
      if (json?.data?.cancelled) setBodyNotice("正在停止…已写入的正文会保留");
      else setBodyNotice("没有找到运行中的任务，可能已经结束");
    } catch {
      setBodyNotice("停止请求失败，请稍后重试");
    }
  }

  // 修改目标时自动保存，下次打开页面沿用（章节目标 + 字数目标 + 字数目标模式）
  function updateGoal(
    patch: { untilChapter?: number; targetWords?: number; wordsMode?: WordsMode },
    limitOverride?: number,
  ) {
    const limit = limitOverride ?? total;
    const nextUntil =
      patch.untilChapter !== undefined
        ? Math.max(4, Math.min(limit, Math.floor(patch.untilChapter) || 4))
        : autoUntil;
    const nextWords =
      patch.targetWords !== undefined ? Math.max(0, Math.floor(patch.targetWords)) : autoWords;
    const nextMode: WordsMode = patch.wordsMode ?? autoWordsMode;
    setAutoUntil(nextUntil);
    setAutoWords(nextWords);
    setAutoWordsMode(nextMode);
    if (goalTimer.current) clearTimeout(goalTimer.current);
    goalTimer.current = setTimeout(() => {
      void fetch(`/api/projects/${id}/goal`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ untilChapter: nextUntil, targetWords: nextWords, wordsMode: nextMode }),
      }).catch(() => null);
    }, 600);
  }

  /** 追加章节：延长总章数并为新增区间补卷骨架 */
  async function extendBook() {
    setExtendBusy(true);
    setExtendError(null);
    try {
      const res = await fetch(`/api/projects/${id}/extend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ addChapters: extendCount }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { targetChapters: number; added: number };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "追加失败");
      const target = json.data.targetChapters;
      rangeTouched.current = false;
      await load();
      setAutoUntil(target);
      updateGoal({ untilChapter: target, targetWords: autoWords }, target);
      setAutoNotice(`已追加 ${json.data.added} 章，总章数变为 ${target} 章；新卷纲会在写到对应章节时自动补`);
    } catch (e) {
      setExtendError((e as Error).message);
    } finally {
      setExtendBusy(false);
    }
  }

  async function startAutopilot() {
    setAutoBusy(true);
    setAutoError(null);
    setAutoWarn(null);
    setAutoCurrent(0);
    setAutoOverall(0);
    setAutoNotice("已提交自动巡航任务…");
    try {
      const res = await fetch(`/api/projects/${id}/autopilot`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ until: autoUntil, targetWords: autoWords, wordsMode: autoWordsMode, chunkSize: 10 }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "启动失败");
      await followAutopilotTask(json.data.taskId);
    } catch (e) {
      setAutoError((e as Error).message);
      setAutoBusy(false);
    }
  }

  async function stopAutopilot() {
    setAutoWarn(null);
    try {
      const res = await fetch(`/api/projects/${id}/autopilot`, { method: "DELETE" });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; data?: { cancelled?: boolean } } | null;
      if (json?.data?.cancelled) setAutoNotice("正在停止…当前章已写内容会保留");
      else setAutoError("没有找到运行中的任务，可能已经结束");
    } catch {
      setAutoError("停止请求失败，请稍后重试");
    }
  }

  useEffect(() => {
    const el = liveRef.current;
    if (el && liveFollow.current) el.scrollTop = el.scrollHeight;
  }, [bodyLiveText]);

  // 没保存过目标时默认「写完整本」：目标就是全书总章数，不会写十来章就停
  useEffect(() => {
    if (!state || autoUntil > 0) return;
    setAutoUntil(state.total);
  }, [state, autoUntil]);

  // 读取已保存的写作目标
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${id}/goal`, { cache: "no-store" });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { goal?: { untilChapter: number; targetWords?: number; wordsMode?: string } | null };
        };
        if (alive && json.ok && json.data?.goal?.untilChapter) {
          setAutoUntil(json.data.goal.untilChapter);
          setAutoWords(json.data.goal.targetWords ?? 0);
          setAutoWordsMode(json.data.goal.wordsMode === "cap" ? "cap" : "soft");
        }
      } catch {
        /* 没有目标就按默认值 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [id]);

  const fixAlignment = useCallback(async () => {
    setFixBusy(true);
    try {
      const res = await fetch(`/api/projects/${id}/outline/chapters/fix`, { method: "POST" });
      const json = (await res.json()) as {
        ok?: boolean;
        data?: { patched: number; replanted: number; dropped: number; details: string[]; alignment: ChaptersAlignment };
        error?: { message?: string };
      };
      if (!json.ok || !json.data) {
        setNotice(`修复失败：${json.error?.message ?? "未知错误"}`);
        return;
      }
      const { patched, replanted, dropped, details, alignment: next } = json.data;
      setAlignment(next);
      const parts = [
        patched ? `补进 ${patched} 条伏笔操作` : "",
        replanted ? `顺延 ${replanted} 条` : "",
        dropped ? `作废 ${dropped} 条` : "",
      ].filter(Boolean);
      const left = next.summary.error;
      setNotice(
        parts.length
          ? `已修复：${parts.join("、")}${left ? `；还剩 ${left} 章有硬伤` : "；现在没有硬伤了"}${details.length ? `（${details[0]}${details.length > 1 ? ` 等 ${details.length} 处` : ""}）` : ""}`
          : "没有需要修的伏笔错位（节拍类提醒是提示，不会被改动）",
      );
      await load();
    } catch (err) {
      setNotice(`修复失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFixBusy(false);
    }
  }, [id, load]);

  const items = state?.items ?? [];
  const total = state?.total ?? 60;
  const totalWords = items.reduce((sum, i) => sum + (i.wordCount ?? 0), 0);
  const nextWrite = items.find((i) => i.wordCount <= 300);
  const planComplete = (state?.planned ?? 0) >= total;
  const canBatch = Boolean(state) && !(planComplete && !nextWrite);
  // 章纲列表的分组：各卷一段，大结局章单独一段（它们排在目标章数之后，不属于任何卷）
  const chapterGroups: { key: string; label: string; from: number; to: number; finale: boolean }[] = [
    ...(state?.volumes ?? []).map((v) => ({
      key: `v${v.idx}`,
      label: `第 ${v.idx} 卷《${v.title}》`,
      from: v.from,
      to: v.to,
      finale: false,
    })),
    ...(state?.finale
      ? [{ key: "finale", label: "大结局", from: state.finale.from, to: state.finale.to, finale: true }]
      : []),
  ];
  const rangeVolume =
    state?.volumes.find((v) => from >= v.from && from <= v.to) ??
    state?.volumes.find((v) => v.from >= from);

  // 正在写的章号：一键生成看 bodyIdx，自动巡航看 autoCurrent；只用于行内「生成中」徽标
  const writingIdx = bodyBusy ? bodyIdx : autoBusy && autoCurrent > 0 ? autoCurrent : null;

  return (
    <main>
      <PageHeader
        back={{ href: `/projects/${id}`, label: "工作台" }}
        title="章纲与正文"
        desc="每 10 章一批，按卷自动切批。连续 3 章无爽点、连续 3 章断章同式、到期伏笔没回收、目标重复——任一命中整批打回。"
        actions={
          <>
            <button
              className="btn-quiet btn-sm"
              onClick={applyAutoRange}
              disabled={!state || busy || bodyBusy || autoBusy}
            >
              自动匹配
            </button>
            <button className="btn-primary" onClick={generate} disabled={busy || bodyBusy || autoBusy}>
              {busy ? "生成中…" : "生成这一段章纲"}
            </button>
            {bodyBusy ? (
              <button className="btn-ghost" onClick={stopBody}>
                停止
              </button>
            ) : (
              <button className="btn-secondary" onClick={generateBody} disabled={!canBatch || busy || autoBusy}>
                一键生成
              </button>
            )}
            {autoBusy ? (
              <button className="btn-ghost" onClick={stopAutopilot}>
                停止巡航
              </button>
            ) : (
              <button className="btn-secondary" onClick={startAutopilot} disabled={!state || busy || bodyBusy}>
                开始自动巡航
              </button>
            )}
          </>
        }
      />

      <div className="space-y-5">
        {error && (
          <div className="rounded-lg border border-danger/35 bg-danger/10 px-4 py-2.5 text-small text-danger">{error}</div>
        )}
        {notice && (
          <div className="rounded-lg border border-ok/30 bg-ok/10 px-4 py-2.5 text-small text-ok">{notice}</div>
        )}

        {alignment ? (
          <AlignPanel data={alignment} onFix={fixAlignment} busy={fixBusy} onRefresh={load} />
        ) : null}

        {/* ---------- 批量排章：参数 + 一键生成 + 自动巡航 ---------- */}
        <Panel
          title="批量排章"
          desc="先定这一批从第几章排到第几章，再决定连续写几章；目标会保存，下次打开页面继续沿用。"
        >
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <div>
              <label className="label" htmlFor="from">
                起始章
              </label>
              <input
                id="from"
                type="number"
                min={4}
                max={total}
                className="input"
                value={from}
                onChange={(e) => {
                  rangeTouched.current = true;
                  setFrom(Number(e.target.value));
                }}
              />
            </div>
            <div>
              <label className="label" htmlFor="to">
                结束章
              </label>
              <input
                id="to"
                type="number"
                min={from}
                max={total}
                className="input"
                value={to}
                onChange={(e) => {
                  rangeTouched.current = true;
                  setTo(Number(e.target.value));
                }}
              />
            </div>
            <div>
              <label className="label" htmlFor="body-count">
                本次连续生成
              </label>
              <select
                id="body-count"
                className="input"
                value={bodyCount}
                onChange={(e) => setBodyCount(Number(e.target.value))}
                disabled={bodyBusy}
                aria-label="本次连续生成章数"
              >
                {[1, 2, 3, 5].map((n) => (
                  <option key={n} value={n}>
                    {n} 章
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="extend-count">
                追加章节
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="extend-count"
                  type="number"
                  min={1}
                  max={120}
                  className="input w-24"
                  value={extendCount}
                  onChange={(e) => setExtendCount(Number(e.target.value))}
                  disabled={extendBusy || autoBusy || bodyBusy}
                  aria-label="追加章节数"
                />
                <button
                  className="btn-secondary btn-sm shrink-0"
                  onClick={extendBook}
                  disabled={extendBusy || autoBusy || bodyBusy || busy}
                >
                  {extendBusy ? "追加中…" : "追加章节"}
                </button>
              </div>
              <div className="hint">
                当前共 <span className="tabular-nums">{total}</span> 章
              </div>
            </div>
            <div>
              <label className="label" htmlFor="auto-until">
                目标：写到第
              </label>
              <input
                id="auto-until"
                type="number"
                min={4}
                max={total}
                className="input"
                value={autoUntil}
                onChange={(e) => updateGoal({ untilChapter: Number(e.target.value) })}
                disabled={autoBusy}
              />
            </div>
            <div>
              <label className="label" htmlFor="auto-words">
                字数目标（万字）
              </label>
              <input
                id="auto-words"
                type="number"
                min={0}
                step={1}
                className="input"
                value={autoWords > 0 ? autoWords / 10000 : ""}
                placeholder="不设"
                onChange={(e) => updateGoal({ targetWords: Math.round(Number(e.target.value) * 10000) })}
                disabled={autoBusy}
              />
              {autoWords > 0 && (
                <div className="mt-1.5 flex items-center gap-1.5 text-2xs" role="group" aria-label="字数目标模式">
                  <button
                    type="button"
                    className={`rounded-md border px-2 py-1 transition-colors disabled:opacity-40 ${
                      autoWordsMode === "soft"
                        ? "border-primary/60 bg-primary/10 text-ink"
                        : "border-lineStrong bg-elevated text-muted hover:text-ink"
                    }`}
                    onClick={() => updateGoal({ wordsMode: "soft" })}
                    disabled={autoBusy}
                    title="字数目标只作预算提醒：到数后在进度里提示一句，继续写满目标章节，不会中途停下"
                    aria-pressed={autoWordsMode === "soft"}
                  >
                    写满章节
                  </button>
                  <button
                    type="button"
                    className={`rounded-md border px-2 py-1 transition-colors disabled:opacity-40 ${
                      autoWordsMode === "cap"
                        ? "border-primary/60 bg-primary/10 text-ink"
                        : "border-lineStrong bg-elevated text-muted hover:text-ink"
                    }`}
                    onClick={() => updateGoal({ wordsMode: "cap" })}
                    disabled={autoBusy}
                    title="全书达到字数目标就停下，剩下的章节不写（用于控制预算）"
                    aria-pressed={autoWordsMode === "cap"}
                  >
                    到数即停
                  </button>
                </div>
              )}
            </div>
          </div>

          {extendError && (
            <div className="mt-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-micro text-danger">
              {extendError}
            </div>
          )}

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <Stat label="已排章纲" value={state?.planned ?? 0} unit={`/ ${total} 章`} hint="含黄金三章" />
            <Stat
              label="全书字数"
              value={(statsWords ?? totalWords).toLocaleString("zh-CN")}
              unit="字"
              hint="生成过程中每 5 秒刷新"
            />
            {rangeVolume && (
              <div className="inset min-w-0 px-4 py-3">
                <div className="stat-label">本段所在卷</div>
                <div className="mt-1 truncate text-small font-medium text-ink">
                  第 {rangeVolume.idx} 卷《{rangeVolume.title}》
                </div>
                <div className="mt-0.5 text-2xs tabular-nums text-faint">
                  {rangeVolume.from}–{rangeVolume.to} 章
                </div>
              </div>
            )}
          </div>

          {/* 一键生成正文 */}
          <div className="mt-5 border-t border-line pt-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-small font-medium text-ink">一键生成正文</h3>
                <p className="mt-1 text-micro text-muted">
                  {nextWrite
                    ? `从第 ${nextWrite.chapterIdx} 章开始连续生成`
                    : planComplete
                      ? "所有章节的正文都已写完"
                      : "当前章纲已写完，将自动排下一段章纲再写"}
                  {bodyIdx ? ` · 正在写第 ${bodyIdx} 章（约 ${bodyChars} 字）` : ""}
                </p>
              </div>
              {settlePending > 0 && (
                <button
                  className="btn-secondary btn-sm shrink-0"
                  onClick={settleUnresolved}
                  disabled={settleBusy || bodyBusy || autoBusy || busy}
                  title="对未对平的章逐章重结算：抽状态卡 → 对账 → 必要时补写 → 复抽确认"
                >
                  {settleBusy ? "结算中…" : `待结算（${settlePending}）`}
                </button>
              )}
            </div>
            <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-faint">
              <span>跨卷会自动补齐下一卷卷纲与章纲</span>
              <span title="一章写完会跑章末结算与质量门禁；结算没对平、必达点没落地、事实冲突、视角乱切、结尾截断、开头无冲突时，会自动按右侧未达成项把这章重写一遍（每章最多一次）">
                结算 / 门禁没过会自动重写一遍
              </span>
            </p>
            {bodyError && (
              <div className="mt-3 rounded-lg border border-danger/35 bg-danger/10 px-3 py-2 text-micro text-danger">
                {bodyError}
              </div>
            )}
            {bodyNotice && !bodyError && (
              <div className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-micro text-ok">
                {bodyNotice}
              </div>
            )}
            {settleNotice && !bodyError && (
              <div className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-micro text-ok">
                {settleNotice}
              </div>
            )}
            {bodyLiveText && (
              <div className="mt-3">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-2xs text-faint">
                  <span>第 {bodyIdx ?? ""} 章 · 实时写入</span>
                  <span>末尾自动跟随，向上滚动可回看</span>
                </div>
                <pre
                  ref={liveRef}
                  onScroll={() => {
                    const el = liveRef.current;
                    if (!el) return;
                    liveFollow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                  }}
                  className="prose-body max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-bg p-4"
                >
                  {bodyLiveText}
                </pre>
              </div>
            )}
          </div>

          {/* 自动巡航 */}
          <div className="mt-5 border-t border-line pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-small font-medium text-ink">自动巡航</h3>
              <span
                className="text-2xs text-faint"
                title="自动巡航会一直写到「目标：写到第 N 章」，每 10 章一批；每章结算/门禁没过会自动重写一遍"
              >
                每批 10 章 · 全书目标 {total} 章
              </span>
            </div>
            <p className="mt-1 text-micro text-muted">
              以「写到第 N 章」为目标，内部每 10 章一批自动继续；可随时停止，也可以离开页面。目标会保存下来，下次打开页面继续沿用；缺章纲、缺卷纲会自动补。
              字数目标默认只是预算提醒（「写满章节」）：到数后在进度里提示一句，章节照常写满；想严格控预算就在字数目标下切到「到数即停」。
            </p>
            {autoBusy && (
              <div className="mt-3">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-2xs text-muted">
                  <span>
                    {autoPhase ? `当前：${autoPhase} · ` : ""}第{" "}
                    <span className="tabular-nums text-ink2">{autoCurrent || "—"}</span> 章 / 目标第{" "}
                    <span className="tabular-nums text-ink2">{autoUntil}</span> 章
                  </span>
                  <span>
                    本次已写 <span className="tabular-nums text-ink2">{autoOverall}</span> 章
                    {autoElapsed > 0 ? ` · 已用时 ${fmtDuration(autoElapsed)}` : ""}
                    {autoEta > 0 ? ` · 预计还需 ${fmtDuration(autoEta)}` : ""}
                  </span>
                </div>
                <ProgressBar
                  tone="accent"
                  value={Math.min(100, Math.round(((autoCurrent || 0) / Math.max(1, autoUntil)) * 100))}
                />
              </div>
            )}
            {autoWords > 0 && (
              <div className="mt-3">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs text-muted">
                  <span>
                    字数：{((statsWords ?? 0) / 10000).toFixed(1)} 万 / 目标 {(autoWords / 10000).toFixed(1)} 万
                  </span>
                  <span className="flex items-center gap-2">
                    {autoWordsMode === "soft" && (statsWords ?? 0) > autoWords && (
                      <span className="text-warn" title="「写满章节」模式下字数目标只作提醒，巡航不会因此停下">
                        已超目标 · 继续写满章节
                      </span>
                    )}
                    <span className="tabular-nums">
                      {Math.min(100, Math.round(((statsWords ?? 0) / Math.max(1, autoWords)) * 100))}%
                    </span>
                  </span>
                </div>
                <ProgressBar
                  tone="ok"
                  value={Math.min(100, Math.round(((statsWords ?? 0) / Math.max(1, autoWords)) * 100))}
                />
              </div>
            )}
            {autoError && (
              <div className="mt-3 rounded-lg border border-danger/35 bg-danger/10 px-3 py-2 text-micro text-danger">
                {autoError}
              </div>
            )}
            {autoWarn && !autoError && (
              <div className="mt-3 rounded-lg border border-warn/35 bg-warn/10 px-3 py-2 text-micro text-warn">
                {autoWarn}
              </div>
            )}
            {autoNotice && !autoError && !autoWarn && (
              <div className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-micro text-ok">
                {autoNotice}
              </div>
            )}
          </div>
        </Panel>

        {/* ---------- 章纲列表：按卷分组 ---------- */}
        <Panel
          title="章纲列表"
          desc={items.length ? `共 ${items.length} 章，按卷分组` : undefined}
          bodyClass="panel-body-tight"
        >
          {items.length === 0 ? (
            <EmptyState
              title="还没有章纲"
              desc="先生成全书大纲，再回来排章纲。"
              action={
                <Link href={`/projects/${id}/outline`} className="btn-primary btn-sm">
                  去排全书大纲 →
                </Link>
              }
            />
          ) : (
            chapterGroups.map((v) => {
              const list = items.filter((i) => i.chapterIdx >= v.from && i.chapterIdx <= v.to);
              if (list.length === 0) return null;
              return (
                <div key={v.key} className="mt-6 first:mt-0">
                  <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 px-1">
                    <h3 className="text-small font-medium text-ink">
                      {v.label}
                    </h3>
                    <span className="text-2xs tabular-nums text-faint">
                      {v.from}–{v.to} 章 · 已排 {list.length} 章
                      {v.finale ? (state?.finale?.written ? " · 已收尾" : " · 巡航会自动写完") : ""}
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="table min-w-[880px] table-fixed">
                      <thead>
                        <tr>
                          <th scope="col" className="w-16">
                            章
                          </th>
                          <th scope="col">本章目标</th>
                          <th scope="col" className="w-20 text-right">
                            字数
                          </th>
                          <th scope="col" className="w-24">
                            状态
                          </th>
                          <th scope="col" className="w-24">
                            更新
                          </th>
                          <th scope="col" className="w-[188px] text-right">
                            操作
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {list.map((c) => {
                          const open = openIdx === c.chapterIdx;
                          const st = chapterStatus(c);
                          const generating = writingIdx === c.chapterIdx;
                          return (
                            <Fragment key={c.chapterIdx}>
                              <tr>
                                <td className="py-3">
                                  <span className="whitespace-nowrap text-micro font-medium tabular-nums text-ink2">
                                    第 {c.chapterIdx} 章
                                  </span>
                                </td>
                                <td className="py-3">
                                  <div className="flex min-w-0 items-center gap-2">
                                    <button
                                      className="min-w-0 flex-1 truncate text-left text-small text-ink transition-colors hover:text-primary"
                                      onClick={() => setOpenIdx(open ? null : c.chapterIdx)}
                                      title="查看完整章纲"
                                    >
                                      {c.goal || "（空）"}
                                    </button>
                                    <span className="flex shrink-0 items-center gap-1.5">
                                      {c.hasPayoff && (
                                        <span className="badge-ok" title="本章有爽点">
                                          爽
                                        </span>
                                      )}
                                      {c.settleStatus === "unresolved" && (
                                        <span className="badge-warn" title="章末结算未对平，打开章节可查看与重试">
                                          结算待处理
                                        </span>
                                      )}
                                      {c.hookType && <span className="badge-muted">{c.hookType}</span>}
                                      {c.isFinale && (
                                        <span
                                          className="badge border-accent/30 bg-accent/10 text-accent"
                                          title={`全书大结局章：排在第 ${total} 章之后，巡航负责收束主线`}
                                        >
                                          大结局
                                        </span>
                                      )}
                                    </span>
                                  </div>
                                </td>
                                <td className="py-3 text-right">
                                  {c.wordCount > 0 ? (
                                    <span className="whitespace-nowrap text-small tabular-nums text-ink2">
                                      {c.wordCount.toLocaleString("zh-CN")}
                                      <span className="ml-1 text-2xs text-faint">字</span>
                                    </span>
                                  ) : (
                                    <span className="text-2xs text-faint">—</span>
                                  )}
                                </td>
                                <td className="py-3">
                                  {generating ? (
                                    <span className="badge border-accent/30 bg-accent/10 text-accent">
                                      <span className="dot animate-pulse bg-accent" />
                                      生成中
                                    </span>
                                  ) : (
                                    <span className={st.cls}>{st.label}</span>
                                  )}
                                </td>
                                <td className="py-3">
                                  <span
                                    className="whitespace-nowrap text-2xs tabular-nums text-faint"
                                    title="正文最近一次生成时间"
                                  >
                                    {c.generatedAt ? shortTime(c.generatedAt) : "—"}
                                  </span>
                                </td>
                                <td className="py-3">
                                  <div className="flex items-center justify-end gap-1 whitespace-nowrap">
                                    <button
                                      className="btn-quiet btn-sm"
                                      title={open ? "收起章纲" : "查看完整章纲"}
                                      onClick={() => setOpenIdx(open ? null : c.chapterIdx)}
                                    >
                                      {open ? "收起" : "章纲"}
                                    </button>
                                    {c.wordCount > 300 && (
                                      <button
                                        className="btn-quiet btn-sm"
                                        onClick={() => {
                                          setPreviewIdx(previewIdx === c.chapterIdx ? null : c.chapterIdx);
                                          setOpenIdx(null);
                                        }}
                                      >
                                        {previewIdx === c.chapterIdx ? "收起" : "正文"}
                                      </button>
                                    )}
                                    <Link
                                      href={`/projects/${id}/chapters/${c.chapterIdx}`}
                                      className="btn-secondary btn-sm"
                                      title="打开编辑器写这一章"
                                    >
                                      去写 →
                                    </Link>
                                  </div>
                                </td>
                              </tr>

                              {open && (
                                <tr>
                                  <td colSpan={6} className="bg-surface2/60 py-4">
                                    <div className="grid gap-3 sm:grid-cols-2">
                                      <OutlineField label="本章目标" value={c.goal} />
                                      <OutlineField label="核心阻力" value={c.conflict} />
                                      <OutlineField label="读者新知道" value={c.infoGain} />
                                      <OutlineField label="目标字数" value={`${c.wordBudget} 字`} />
                                      <OutlineField
                                        label="章末断章"
                                        value={[c.hookType, c.hookText].filter(Boolean).join(" · ")}
                                      />
                                      <OutlineField label="开场承接" value={c.continuityAnchor} />
                                      <OutlineField label="出场人物" value={c.cast.join("、")} />
                                      <OutlineField
                                        label="爽点"
                                        value={c.hasPayoff ? c.payoffType || "有" : "无"}
                                      />
                                    </div>
                                    {c.scenes.length > 0 && (
                                      <div className="mt-3">
                                        <div className="text-2xs text-faint">场景顺序</div>
                                        <ol className="mt-1 list-decimal space-y-1 pl-4 text-small leading-relaxed text-ink2">
                                          {c.scenes.map((s, i) => (
                                            <li key={i}>{s}</li>
                                          ))}
                                        </ol>
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              )}

                              {previewIdx === c.chapterIdx && (
                                <tr>
                                  <td colSpan={6} className="py-4">
                                    <ChapterPreview projectId={id} chapterIdx={c.chapterIdx} />
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })
          )}
        </Panel>
      </div>
    </main>
  );
}

function OutlineField({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <div className="text-2xs text-faint">{label}</div>
      <div className="mt-0.5 text-small leading-relaxed text-ink">{value?.trim() || "—"}</div>
    </div>
  );
}

function AlignPanel({
  data,
  onFix,
  busy,
  onRefresh,
}: {
  data: ChaptersAlignment;
  onFix?: () => void | Promise<void>;
  busy?: boolean;
  onRefresh?: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const bad = data.chapters.filter((c) => c.issues.length > 0);
  const { error, warn, chapters } = data.summary;
  const clean = bad.length === 0;
  return (
    <Panel
      title="与卷纲 / 伏笔计划对齐"
      desc="每章都对着卷纲与伏笔计划核一遍：该埋的伏笔埋了、该收的收了，卷纲节拍能对上。"
      bodyClass="panel-body-tight"
      actions={
        <>
          {onRefresh ? (
            <button
              className="btn-quiet btn-sm"
              onClick={() => void onRefresh()}
              disabled={busy}
              title="重新读一遍章纲与伏笔计划，重新算偏差"
            >
              一键检测偏差
            </button>
          ) : null}
          {onFix ? (
            <button
              className={error > 0 ? "btn-primary btn-sm" : "btn-quiet btn-sm"}
              onClick={() => void onFix()}
              disabled={busy}
              title="只修伏笔错位：没写正文的章直接补上缺的 plant/payoff；正文已定稿的章顺延到后面可写的章"
            >
              {busy ? "修复中…" : error > 0 ? `一键修复（${error} 章）` : "一键修复"}
            </button>
          ) : null}
          {!clean ? (
            <button className="btn-quiet btn-sm" onClick={() => setOpen((v) => !v)}>
              {open ? "收起" : "看是哪几章"}
            </button>
          ) : null}
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        {clean ? (
          <span className="badge-ok">✓ {chapters} 章都对齐了</span>
        ) : (
          <>
            {error > 0 && <span className="badge-danger">{error} 章有硬伤</span>}
            {warn > 0 && <span className="badge-warn">{warn} 章待留意</span>}
          </>
        )}
      </div>
      {open && !clean ? (
        <div className="mt-3 space-y-1.5">
          {bad.slice(0, 20).map((c) => (
            <div key={c.chapterIdx} className="text-micro leading-relaxed">
              <span className={`font-medium ${c.ok ? "text-warn" : "text-danger"}`}>第 {c.chapterIdx} 章</span>
              <span className="ml-1 text-muted">·</span>{" "}
              {c.issues.map((i, k) => (
                <span key={k} className={i.level === "error" ? "text-danger" : "text-warn"}>
                  {k > 0 ? "；" : ""}
                  {i.message}
                </span>
              ))}
            </div>
          ))}
          {bad.length > 20 ? <div className="text-micro text-muted">…另有 {bad.length - 20} 章</div> : null}
        </div>
      ) : null}
    </Panel>
  );
}
