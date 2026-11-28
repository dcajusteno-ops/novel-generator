"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChapterPreview } from "../chapter-preview";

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
    liveText?: string;
    phase?: string;
    elapsedMs?: number;
    etaMs?: number;
  };
  updatedAt?: number;
  liveText?: string;
  error?: { message: string };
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

const STATUS_LABEL: Record<string, string> = {
  planned: "待写",
  pending_text: "待写",
  derived: "已写",
  needs_resync: "需同步",
  confirmed: "已确认",
};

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
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoNotice, setAutoNotice] = useState<string | null>(null);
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

  // 轮询后台任务；离开页面不会中断，回来后重新接上
  const waitForTask = useCallback(
    async (taskId: string, onTick: (t: TaskView) => void): Promise<TaskView> => {
      for (let i = 0; i < 1200; i++) {
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: TasksData; error?: { message: string } };
        if (!json.ok || !json.data) throw new Error(json.error?.message ?? "任务状态读取失败");
        const task = [...json.data.active, ...json.data.recent].find((t) => t.id === taskId);
        if (task) {
          onTick(task);
          if (task.status !== "queued" && task.status !== "running") return task;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      throw new Error("任务超时，未拿到结果");
    },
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
        setAutoNotice(final.status === "cancelled" ? "自动巡航已停止" : "自动巡航完成");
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

  // 修改目标时自动保存，下次打开页面沿用（章节目标 + 字数目标）
  function updateGoal(patch: { untilChapter?: number; targetWords?: number }, limitOverride?: number) {
    const limit = limitOverride ?? total;
    const nextUntil =
      patch.untilChapter !== undefined
        ? Math.max(4, Math.min(limit, Math.floor(patch.untilChapter) || 4))
        : autoUntil;
    const nextWords =
      patch.targetWords !== undefined ? Math.max(0, Math.floor(patch.targetWords)) : autoWords;
    setAutoUntil(nextUntil);
    setAutoWords(nextWords);
    if (goalTimer.current) clearTimeout(goalTimer.current);
    goalTimer.current = setTimeout(() => {
      void fetch(`/api/projects/${id}/goal`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ untilChapter: nextUntil, targetWords: nextWords }),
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
    setAutoCurrent(0);
    setAutoOverall(0);
    setAutoNotice("已提交自动巡航任务…");
    try {
      const res = await fetch(`/api/projects/${id}/autopilot`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ until: autoUntil, targetWords: autoWords, chunkSize: 10 }),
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

  useEffect(() => {
    if (!state || autoUntil > 0) return;
    const next = state.items.find((i) => i.wordCount <= 300)?.chapterIdx ?? 4;
    setAutoUntil(Math.min(state.total, Math.max(4, next + 9)));
  }, [state, autoUntil]);

  // 读取已保存的写作目标
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${id}/goal`, { cache: "no-store" });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { goal?: { untilChapter: number; targetWords?: number } | null };
        };
        if (alive && json.ok && json.data?.goal?.untilChapter) {
          setAutoUntil(json.data.goal.untilChapter);
          setAutoWords(json.data.goal.targetWords ?? 0);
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
  const rangeVolume =
    state?.volumes.find((v) => from >= v.from && from <= v.to) ??
    state?.volumes.find((v) => v.from >= from);

  return (
    <main className="mx-auto max-w-5xl px-6 py-8">
      <div className="mb-5">
        <Link href={`/projects/${id}`} className="text-2xs text-muted hover:text-ink">
          ← 工作台
        </Link>
        <h1 className="mt-2 font-ui text-xl font-semibold">章纲</h1>
        <p className="mt-1 text-xs text-muted">
          每 10 章一批，按卷自动切批。连续 3 章无爽点、连续 3 章断章同式、到期伏笔没回收、目标重复——任一命中整批打回。
        </p>
      </div>

      {alignment ? (
        <AlignPanel data={alignment} onFix={fixAlignment} busy={fixBusy} onRefresh={load} />
      ) : null}

      <div className="mb-3 flex flex-wrap items-end gap-3 rounded-lg border border-line bg-elevated px-4 py-3">
        <div>
          <label className="label" htmlFor="from">
            从
          </label>
          <input
            id="from"
            type="number"
            min={4}
            max={total}
            className="input w-24"
            value={from}
            onChange={(e) => {
              rangeTouched.current = true;
              setFrom(Number(e.target.value));
            }}
          />
        </div>
        <div>
          <label className="label" htmlFor="to">
            到
          </label>
          <input
            id="to"
            type="number"
            min={from}
            max={total}
            className="input w-24"
            value={to}
            onChange={(e) => {
              rangeTouched.current = true;
              setTo(Number(e.target.value));
            }}
          />
        </div>
        <button className="btn-primary" onClick={generate} disabled={busy || bodyBusy || autoBusy}>
          {busy ? "生成中…" : "生成这一段章纲"}
        </button>
        <button className="btn-ghost text-2xs" onClick={applyAutoRange} disabled={!state || busy || bodyBusy || autoBusy}>
          自动匹配
        </button>
        <div className="ml-auto text-right">
          <div className="text-2xs text-muted">
            已排 {state?.planned ?? 0} / {total} 章
            <span className="ml-1 text-muted/50">（含黄金三章）</span>
          </div>
          <div className="mt-0.5 text-2xs text-ok">
            全书 {(statsWords ?? totalWords).toLocaleString("zh-CN")} 字
          </div>
          {rangeVolume && (
            <div className="mt-0.5 text-2xs text-primary/80">
              本段落在第 {rangeVolume.idx} 卷《{rangeVolume.title}》（{rangeVolume.from}–{rangeVolume.to} 章）
            </div>
          )}
        </div>
      </div>

      <div className="mb-4 rounded-lg border border-primary/30 bg-primary/6 px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-ink">一键生成正文</div>
            <div className="mt-0.5 text-2xs leading-relaxed text-muted">
              {nextWrite
                ? `从第 ${nextWrite.chapterIdx} 章开始连续生成`
                : planComplete
                  ? "所有章节的正文都已写完"
                  : "当前章纲已写完，将自动排下一段章纲再写"}
              {bodyIdx ? ` · 正在写第 ${bodyIdx} 章（约 ${bodyChars} 字）` : ""}
              <span className="ml-1 text-muted/60">· 跨卷会自动补齐下一卷卷纲与章纲</span>
              <span
                className="ml-1 text-muted/60"
                title="一章写完会跑章末结算与质量门禁；结算没对平、必达点没落地、事实冲突、视角乱切、结尾截断、开头无冲突时，会自动按右侧未达成项把这章重写一遍（每章最多一次）"
              >
                · 结算/门禁没过会自动重写一遍
              </span>
            </div>
          </div>
          <select
            className="input w-24 py-1 text-2xs"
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
          {bodyBusy ? (
            <button className="btn-ghost text-2xs" onClick={stopBody}>
              停止
            </button>
          ) : (
            <button className="btn-primary text-2xs" onClick={generateBody} disabled={!canBatch || busy || autoBusy}>
              一键生成
            </button>
          )}
          {settlePending > 0 && (
            <button
              className="btn-ghost text-2xs"
              onClick={settleUnresolved}
              disabled={settleBusy || bodyBusy || autoBusy || busy}
              title="对未对平的章逐章重结算：抽状态卡 → 对账 → 必要时补写 → 复抽确认"
            >
              {settleBusy ? "结算中…" : `待结算（${settlePending}）`}
            </button>
          )}
        </div>
        {bodyError && (
          <div className="mt-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-2xs text-danger">
            {bodyError}
          </div>
        )}
        {bodyNotice && !bodyError && (
          <div className="mt-2 rounded-lg border border-ok/30 bg-ok/10 px-3 py-1.5 text-2xs text-ok">
            {bodyNotice}
          </div>
        )}
        {settleNotice && !bodyError && (
          <div className="mt-2 rounded-lg border border-ok/30 bg-ok/10 px-3 py-1.5 text-2xs text-ok">
            {settleNotice}
          </div>
        )}
        {bodyLiveText && (
          <div className="mt-2">
            <div className="mb-1 text-[10px] text-muted">
              第 {bodyIdx ?? ""} 章 · 实时写入（末尾自动跟随，向上滚动可回看）
            </div>
            <pre
              ref={liveRef}
              onScroll={() => {
                const el = liveRef.current;
                if (!el) return;
                liveFollow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              }}
              className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-[#1d1622] p-3 font-prose text-[13px] leading-relaxed text-ink/90"
            >
              {bodyLiveText}
            </pre>
          </div>
        )}
      </div>

      <div className="mb-4 rounded-lg border border-accent/35 bg-accent/6 px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-ink">自动巡航</div>
            <div className="mt-0.5 text-2xs leading-relaxed text-muted">
              以「写到第 N 章」为目标，内部每 10 章一批自动继续；可随时停止，也可以离开页面。
            </div>
            <div className="mt-0.5 text-[10px] leading-relaxed text-muted/55">
              目标会保存下来，下次打开页面继续沿用；缺章纲、缺卷纲会自动补。
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted/70">
              <span>总章数 {total}</span>
              <input
                type="number"
                min={1}
                max={120}
                className="input w-14 py-0.5 text-2xs"
                value={extendCount}
                onChange={(e) => setExtendCount(Number(e.target.value))}
                disabled={extendBusy || autoBusy || bodyBusy}
                aria-label="追加章节数"
              />
              <button
                className="btn-ghost px-2 py-0.5 text-2xs"
                onClick={extendBook}
                disabled={extendBusy || autoBusy || bodyBusy || busy}
              >
                {extendBusy ? "追加中…" : "追加章节"}
              </button>
              {extendError && <span className="text-[10px] text-danger">{extendError}</span>}
            </div>
          </div>
          <label className="text-2xs text-muted" htmlFor="auto-until">
            目标：写到第
            <input
              id="auto-until"
              type="number"
              min={4}
              max={total}
              className="input mx-1 inline-block w-16 py-1 text-2xs"
              value={autoUntil}
              onChange={(e) => updateGoal({ untilChapter: Number(e.target.value) })}
              disabled={autoBusy}
            />
            章
          </label>
          <label className="text-2xs text-muted" htmlFor="auto-words">
            字数
            <input
              id="auto-words"
              type="number"
              min={0}
              step={1}
              className="input mx-1 inline-block w-20 py-1 text-2xs"
              value={autoWords > 0 ? autoWords / 10000 : ""}
              placeholder="不设"
              onChange={(e) => updateGoal({ targetWords: Math.round(Number(e.target.value) * 10000) })}
              disabled={autoBusy}
            />
            万字
          </label>
          <span
            className="text-2xs text-muted/50"
            title="自动巡航会一直写到「目标：写到第 N 章」，每 10 章一批；每章结算/门禁没过会自动重写一遍"
          >
            每批 10 章 · 全书目标 {total} 章
          </span>
          {autoBusy ? (
            <button className="btn-ghost text-2xs" onClick={stopAutopilot}>
              停止巡航
            </button>
          ) : (
            <button
              className="btn-primary text-2xs"
              onClick={startAutopilot}
              disabled={!state || busy || bodyBusy}
            >
              开始自动巡航
            </button>
          )}
        </div>
        {autoBusy && (
          <div className="mt-2">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[10px] text-muted">
              <span>
                {autoPhase ? `当前：${autoPhase} · ` : ""}第 {autoCurrent || "—"} 章 / 目标第 {autoUntil} 章
              </span>
              <span>
                本次已写 {autoOverall} 章
                {autoElapsed > 0 ? ` · 已用时 ${fmtDuration(autoElapsed)}` : ""}
                {autoEta > 0 ? ` · 预计还需 ${fmtDuration(autoEta)}` : ""}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-elevated">
              <div
                className="h-full rounded-full bg-accent transition-all"
                style={{
                  width: `${Math.min(100, Math.round(((autoCurrent || 0) / Math.max(1, autoUntil)) * 100))}%`,
                }}
              />
            </div>
          </div>
        )}
        {autoWords > 0 && (
          <div className="mt-2">
            <div className="mb-1 flex items-center justify-between text-[10px] text-muted">
              <span>
                字数：{((statsWords ?? 0) / 10000).toFixed(1)} 万 / 目标 {(autoWords / 10000).toFixed(1)} 万
              </span>
              <span>{Math.min(100, Math.round(((statsWords ?? 0) / Math.max(1, autoWords)) * 100))}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-elevated">
              <div
                className="h-full rounded-full bg-ok transition-all"
                style={{
                  width: `${Math.min(100, Math.round(((statsWords ?? 0) / Math.max(1, autoWords)) * 100))}%`,
                }}
              />
            </div>
          </div>
        )}
        {autoError && (
          <div className="mt-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-2xs text-danger">
            {autoError}
          </div>
        )}
        {autoNotice && !autoError && (
          <div className="mt-2 rounded-lg border border-ok/30 bg-ok/10 px-3 py-1.5 text-2xs text-ok">
            {autoNotice}
          </div>
        )}
      </div>

      {error && (
        <div className="mb-3 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</div>
      )}
      {notice && (
        <div className="mb-3 rounded-lg border border-ok/40 bg-ok/10 px-3 py-2 text-xs text-ok">{notice}</div>
      )}

      {items.length === 0 ? (
        <div className="card px-6 py-16 text-center">
          <p className="text-sm text-muted">还没有章纲</p>
          <p className="mt-1 text-2xs text-muted/60">先生成全书大纲，再回来排章纲</p>
        </div>
      ) : (
        <div className="space-y-4">
          {(state?.volumes ?? []).map((v) => {
            const list = items.filter((i) => i.chapterIdx >= v.from && i.chapterIdx <= v.to);
            if (list.length === 0) return null;
            return (
              <section key={v.idx}>
                <h2 className="mb-1.5 text-2xs text-muted">
                  第 {v.idx} 卷《{v.title}》 · {v.from}–{v.to} 章
                </h2>
                <div className="card divide-y divide-line">
                  {list.map((c) => {
                    const open = openIdx === c.chapterIdx;
                    return (
                      <div key={c.chapterIdx} className="px-3 py-2">
                        <div className="flex items-center gap-3">
                          <span className="w-12 shrink-0 text-2xs text-muted/70">第{c.chapterIdx}章</span>
                          <button
                            className="min-w-0 flex-1 truncate text-left text-xs text-ink hover:text-primary"
                            onClick={() => setOpenIdx(open ? null : c.chapterIdx)}
                            title="查看完整章纲"
                          >
                            {c.goal || "（空）"}
                          </button>
                          {c.hasPayoff && <span className="chip shrink-0 border-ok/30 text-ok">爽</span>}
                          {c.settleStatus === "unresolved" && (
                            <span className="chip shrink-0 border-warn/40 text-warn" title="章末结算未对平，打开章节可查看与重试">
                              结算待处理
                            </span>
                          )}
                          {c.hookType && <span className="chip shrink-0 text-2xs">{c.hookType}</span>}
                          <span
                            className={`w-14 shrink-0 text-2xs ${
                              c.wordCount > 300 ? "text-ok" : "text-muted/60"
                            }`}
                          >
                            {c.wordCount > 300
                              ? `${c.wordCount} 字`
                              : STATUS_LABEL[c.status] ?? c.status}
                          </span>
                          {c.generatedAt && (
                            <span className="w-20 shrink-0 text-2xs text-muted/50" title="正文最近一次生成时间">
                              {shortTime(c.generatedAt)}
                            </span>
                          )}
                          {c.wordCount > 300 && (
                            <button
                              className="shrink-0 text-2xs text-primary hover:underline"
                              onClick={() => {
                                setPreviewIdx(previewIdx === c.chapterIdx ? null : c.chapterIdx);
                                setOpenIdx(null);
                              }}
                            >
                              {previewIdx === c.chapterIdx ? "收起正文" : "预览正文"}
                            </button>
                          )}
                          <button
                            className="shrink-0 text-2xs text-primary hover:underline"
                            onClick={() => setOpenIdx(open ? null : c.chapterIdx)}
                          >
                            {open ? "收起" : "查看章纲"}
                          </button>
                          <Link
                            href={`/projects/${id}/chapters/${c.chapterIdx}`}
                            className="shrink-0 text-2xs text-primary hover:underline"
                          >
                            去写 →
                          </Link>
                        </div>

                        {open && (
                          <div className="mt-2 space-y-2 rounded-lg border border-line bg-elevated px-3 py-2.5">
                            <div className="grid gap-2 sm:grid-cols-2">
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
                              <div>
                                <div className="text-2xs text-muted">场景顺序</div>
                                <ol className="mt-1 list-decimal space-y-0.5 pl-4 text-2xs leading-relaxed text-ink">
                                  {c.scenes.map((s, i) => (
                                    <li key={i}>{s}</li>
                                  ))}
                                </ol>
                              </div>
                            )}
                          </div>
                        )}

                        {previewIdx === c.chapterIdx && (
                          <div className="mt-2">
                            <ChapterPreview projectId={id} chapterIdx={c.chapterIdx} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </main>
  );
}

function OutlineField({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <div className="text-2xs text-muted">{label}</div>
      <div className="mt-0.5 text-2xs leading-relaxed text-ink">{value?.trim() || "—"}</div>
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
    <div
      className={`mb-3 rounded-lg border px-4 py-3 ${
        clean ? "border-ok/30 bg-ok/5" : error > 0 ? "border-danger/40 bg-danger/5" : "border-warn/40 bg-warn/5"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-2xs font-medium">与卷纲 / 伏笔计划对齐</span>
        {clean ? (
          <span className="text-2xs text-ok">✓ {chapters} 章都对齐了</span>
        ) : (
          <span className={`text-2xs ${error > 0 ? "text-danger" : "text-warn"}`}>
            {error > 0 ? `${error} 章有硬伤` : ""}
            {error > 0 && warn > 0 ? " · " : ""}
            {warn > 0 ? `${warn} 章待留意` : ""}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {onRefresh ? (
            <button
              className="btn-quiet text-2xs"
              onClick={() => void onRefresh()}
              disabled={busy}
              title="重新读一遍章纲与伏笔计划，重新算偏差"
            >
              一键检测偏差
            </button>
          ) : null}
          {onFix ? (
            <button
              className={`text-2xs ${error > 0 ? "btn-primary" : "btn-quiet"}`}
              onClick={() => void onFix()}
              disabled={busy}
              title="只修伏笔错位：没写正文的章直接补上缺的 plant/payoff；正文已定稿的章顺延到后面可写的章"
            >
              {busy ? "修复中…" : error > 0 ? `一键修复（${error} 章）` : "一键修复"}
            </button>
          ) : null}
          {!clean ? (
            <button className="btn-quiet text-2xs" onClick={() => setOpen((v) => !v)}>
              {open ? "收起" : "看是哪几章"}
            </button>
          ) : null}
        </div>
      </div>
      {open && !clean ? (
        <div className="mt-2 space-y-1.5">
          {bad.slice(0, 20).map((c) => (
            <div key={c.chapterIdx} className="text-2xs leading-relaxed">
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
          {bad.length > 20 ? <div className="text-2xs text-muted">…另有 {bad.length - 20} 章</div> : null}
        </div>
      ) : null}
    </div>
  );
}
