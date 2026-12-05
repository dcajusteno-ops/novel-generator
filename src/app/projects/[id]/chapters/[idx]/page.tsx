"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { MetaRow, PageHeader, Panel } from "@/components/ui/primitives";
import { waitTask } from "../../wait-task";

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
    /** 全书大结局章 */
    isFinale: boolean;
    status: string;
  } | null;
  summary: { l1: string; l2: string; mood: string } | null;
  settle: { status: "clean" | "settled" | "unresolved" | "skipped"; drift: string[]; note: string; updatedAt: number } | null;
  budget: { target: number; softMin: number; softMax: number; hardMax: number; over: boolean } | null;
  ruleIssues?: { type: string; description: string }[];
  quality: { metrics: Record<string, unknown>; gates: Gate[]; verdict: string; stage: string } | null;
}
interface SettleRunView {
  status: "clean" | "settled" | "unresolved" | "skipped";
  drift: string[];
  note: string;
  createdAt: number;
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

interface ReviewMatchView {
  id: string;
  chapters: number[];
  evidence: { chapter: number; quote: string }[];
  description: string;
  suggestion: string;
  status: string;
  result?: { note?: string };
}

interface ReviewNoteView {
  id: string;
  chapterIdx: number;
  instruction: string;
  status: string;
  matches: ReviewMatchView[];
}

const NOTE_STATUS: Record<string, string> = {
  located: "已定位",
  fixing: "修复中",
  fixed: "已修复",
  partial: "部分修复",
  dismissed: "已忽略",
  open: "待修",
  applied: "已应用",
  failed: "失败",
  reverted: "已回滚",
  skipped: "跳过",
};

const SETTLE_LABEL: Record<string, string> = {
  clean: "已对平",
  settled: "已补平",
  unresolved: "待处理",
  skipped: "已跳过",
};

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

const OUTLINE_STATUS_LABEL: Record<string, string> = {
  planned: "待写",
  pending_text: "待写",
  derived: "已写",
  needs_resync: "需同步",
  confirmed: "已确认",
};

export default function ChapterEditor() {
  const params = useParams<{ id: string; idx: string }>();
  const router = useRouter();
  const { id, idx } = params;
  const idxNum = Number(idx) || 1;
  const [data, setData] = useState<ChapterData | null>(null);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"" | "generate" | "deslop" | "save" | "fix" | "retitle">("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deslopDiff, setDeslopDiff] = useState<{ before: number; after: number; text: string } | null>(null);
  const [tab, setTab] = useState<"quality" | "context" | "notes">("quality");
  const [ctx, setCtx] = useState<ContextData | null>(null);
  const [ctxBusy, setCtxBusy] = useState(false);
  const [ctxError, setCtxError] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [settling, setSettling] = useState(false);
  const [ruleBusy, setRuleBusy] = useState(false);
  const [settleOpenAll, setSettleOpenAll] = useState(false);
  const [settleHistory, setSettleHistory] = useState<SettleRunView[]>([]);
  const [trimming, setTrimming] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [notes, setNotes] = useState<ReviewNoteView[]>([]);
  const [notesBusy, setNotesBusy] = useState(false);
  const [noteInput, setNoteInput] = useState("");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteTask, setNoteTask] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/chapters/${idx}`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: ChapterData; error?: { message: string } };
    if (json.ok && json.data) {
      setData(json.data);
      setDraft(json.data.chapter?.content ?? "");
      setDirty(false);
      void fetch(`/api/projects/${id}/chapters/${idx}/settle`, { cache: "no-store" })
        .then((r) => r.json())
        .then((j: { ok: boolean; data?: { history?: SettleRunView[] } }) => {
          if (j.ok) setSettleHistory(j.data?.history ?? []);
        })
        .catch(() => {});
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

  const loadNotes = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${id}/reviews?chapter=${idx}`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: { notes: ReviewNoteView[] }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "加载失败");
      setNotes(json.data?.notes ?? []);
    } catch (e) {
      setNoteError((e as Error).message);
    }
  }, [id, idx]);

  const submitNote = async () => {
    const text = noteInput.trim();
    if (text.length < 4) {
      setNoteError("意见至少写 4 个字");
      return;
    }
    setNotesBusy(true);
    setNoteError(null);
    try {
      const res = await fetch(`/api/projects/${id}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chapterIdx: Number(idx), instruction: text }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { note: ReviewNoteView; matches: ReviewMatchView[] }; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "定位失败");
      setNotes((prev) => [{ ...json.data!.note, matches: json.data!.matches }, ...prev]);
      setNoteInput("");
      setNotice(
        json.data.matches.length
          ? `已定位 ${json.data.matches.length} 处，可点「一键修复」`
          : "没有定位到相关句子：换个说法，或先看相邻章节",
      );
    } catch (e) {
      setNoteError((e as Error).message);
    } finally {
      setNotesBusy(false);
    }
  };

  const applyNote = async (noteId: string) => {
    setNotesBusy(true);
    setNoteError(null);
    setNoteTask(noteId);
    try {
      const res = await fetch(`/api/projects/${id}/reviews/${noteId}`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "启动失败");
      const taskId = json.data?.taskId;
      if (taskId) {
        const final = await waitTask<TaskView>(id, taskId, (t) => {
          if (t.progress.message) setNotice(t.progress.message);
        });
        setNotice(final.status === "done" ? final.progress.message ?? "修复完成" : final.error?.message ?? "已停止");
      }
      await Promise.all([loadNotes(), load()]);
    } catch (e) {
      setNoteError((e as Error).message);
    } finally {
      setNotesBusy(false);
      setNoteTask(null);
    }
  };

  const dismissNote = async (noteId: string) => {
    try {
      await fetch(`/api/projects/${id}/reviews/${noteId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "dismissed" }),
      });
      await loadNotes();
    } catch (e) {
      setNoteError((e as Error).message);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  // 如果生成任务是在别的页面启动的（或切页离开），回来后自动接上进度
  useEffect(() => {
    let alive = true;
    const ac = new AbortController();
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
        try {
          const final = await waitTask<TaskView>(
            id,
            job.id,
            (t) => {
              if (t.progress.chars) setNotice(`生成中：约 ${t.progress.chars} 字`);
            },
            { signal: ac.signal },
          );
          if (!alive) return;
          await load();
          setBusy("");
          setNotice(final.status === "done" ? "生成完成" : final.error?.message ?? "已停止");
        } catch {
          if (alive) setBusy("");
        }
      } catch {
        /* 没有任务就正常显示 */
      }
    })();
    return () => {
      alive = false;
      ac.abort();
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
          // 后台在返修/重写/结算时推的进度说明，让用户知道「还没卡死，正在修第几轮」
          if (ev === "note") setNotice(String(payload.message));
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

  async function trimNow() {
    if (dirty) {
      setError("先保存当前修改，再压缩");
      return;
    }
    if (!(await dialogConfirm("让模型整章压缩到字数预算：不删情节、不动数字和专名，结尾必须收住。失败会保留原文。继续？"))) return;
    setTrimming(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/trim`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { trimmed: boolean; before: number; after: number; reason?: string };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "压缩失败");
      const r = json.data;
      setNotice(
        r.trimmed ? `已压缩：${r.before} → ${r.after} 字` : `未压缩，原文保留${r.reason ? `（${r.reason}）` : ""}`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTrimming(false);
    }
  }

  async function cleanMarkdown() {
    if (dirty) {
      setError("先保存当前修改，再清洗正文");
      return;
    }
    setCleaning(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/clean`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          changed: boolean;
          before: number;
          after: number;
          brokenChars?: number;
          droppedParagraphs?: number;
          droppedNear?: number;
          mergedVariants?: number;
        };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "清洗失败");
      const r = json.data;
      if (!r.changed) {
        setNotice("正文很干净，没有需要清洗的内容");
      } else {
        const bits: string[] = [];
        if (r.brokenChars) bits.push(`修掉 ${r.brokenChars} 个乱码字符`);
        if (r.droppedParagraphs) bits.push(`删掉 ${r.droppedParagraphs} 段复读`);
        if (r.droppedNear) bits.push(`删掉 ${r.droppedNear} 段近似复读`);
        if (r.mergedVariants) bits.push(`合并 ${r.mergedVariants} 段变体`);
        setNotice(`已清洗正文：${r.before} → ${r.after} 字（${bits.join("，")}）`);
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCleaning(false);
    }
  }

  async function settleNow() {
    if (dirty) {
      setError("先保存当前修改，再结算");
      return;
    }
    setSettling(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/settle`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { result: { status: string; changed: boolean; note?: string } };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "结算失败");
      const r = json.data.result;
      const label =
        r.status === "clean" ? "本来就对平，无需修改" : r.status === "settled" ? "已对平" : r.status === "skipped" ? "已跳过" : "未对平";
      setNotice(`章末结算：${label}${r.note ? ` · ${r.note}` : ""}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSettling(false);
    }
  }

  async function fixRules() {
    setRuleBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/rules/fix`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        error?: { message: string };
        data?: {
          done: number;
          failed: number;
          skipped: number;
          notes: { type: string; note: string }[];
          remaining: { type: string; description: string }[];
        };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "修复失败");
      const d = json.data!;
      const tail = d.notes
        .filter((n) => n.note)
        .slice(0, 2)
        .map((n) => `${n.type}：${n.note}`)
        .join("；");
      setNotice(
        `规则修复：解决 ${d.done}，失败 ${d.failed}，跳过 ${d.skipped}，剩余 ${d.remaining.length}${tail ? `（${tail}）` : ""}`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRuleBusy(false);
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
      const json = (await res.json()) as {
        ok: boolean;
        error?: { message: string };
        data?: { ruleIssues?: { type: string; description: string }[] };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "保存失败");
      const issues = json.data?.ruleIssues ?? [];
      if (issues.length > 0) {
        const head = issues
          .slice(0, 2)
          .map((i) => `${i.type}：${i.description}`)
          .join("；");
        setNotice(
          `已保存为新版本，但规则自检发现 ${issues.length} 处冲突：${head}${issues.length > 2 ? "…" : ""}。可到「质量」页签点「重新体检」或一键修。`,
        );
      } else {
        setNotice("已保存为新版本，规则自检通过");
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  /** 重构标题：模型起名，没配模型就按章纲清洗 */
  async function retitle() {
    setBusy("retitle");
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/chapters/${idx}/retitle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "auto" }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        error?: { message: string };
        data?: { title: string; previous: string; usedModel: boolean };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "重构标题失败");
      setNotice(
        json.data.usedModel
          ? `标题已重构：${json.data.title}`
          : `模型没参与（多半是没配模型），按章纲整理成：${json.data.title}`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  /** 上一章 / 下一章：没保存的修改先确认，避免切页丢稿 */
  const goTo = useCallback(
    async (delta: number) => {
      const target = idxNum + delta;
      if (target < 1) return;
      if (dirty) {
        const goOn = await dialogConfirm({
          title: "还有没保存的修改",
          message: `切到第 ${target} 章后，这里改的内容会丢。继续吗？`,
          confirmText: "继续切换",
        });
        if (!goOn) return;
      }
      router.push(`/projects/${id}/chapters/${target}`);
    },
    [dirty, id, idxNum, router],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        void goTo(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        void goTo(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goTo]);

  const ch = data?.chapter;
  const gates = data?.quality?.gates ?? [];
  const words = draft.replace(/\s/g, "").length;

  return (
    <main>
      <PageHeader
        back={{ href: `/projects/${id}`, label: "工作台" }}
        title={
          <>
            第 {idx} 章
            {ch?.title ? <span className="ml-2 text-h2 font-normal text-muted">· {ch.title}</span> : null}
          </>
        }
        desc={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="tabular-nums">{words.toLocaleString("zh-CN")} 字</span>
            {ch && (
              <span
                className={
                  ch.status === "needs_review"
                    ? "badge-warn"
                    : ch.status === "accepted" || ch.status === "deslopped"
                      ? "badge-ok"
                      : ch.status === "generated"
                        ? "badge-primary"
                        : "badge-muted"
                }
              >
                {STATUS_LABEL[ch.status] ?? ch.status}
              </span>
            )}
            {ch && <span>第 {ch.version} 版</span>}
            {ch?.updatedAt && <span>更新于 {formatTime(ch.updatedAt)}</span>}
            {ch?.generatedAt && <span>生成于 {formatTime(ch.generatedAt)}</span>}
            {data?.outline?.status && (
              <span>章纲 · {OUTLINE_STATUS_LABEL[data.outline.status] ?? "已就绪"}</span>
            )}
          </span>
        }
        actions={
          <>
            <button
              className="btn-secondary btn-sm"
              onClick={() => void goTo(-1)}
              disabled={idxNum <= 1 || busy !== ""}
              title="上一章（Alt + ←）"
            >
              ← 上一章
            </button>
            <button
              className="btn-secondary btn-sm"
              onClick={() => void goTo(1)}
              disabled={busy !== ""}
              title="下一章（Alt + →）。目标章还没章纲也能进，进去点「生成本章」"
            >
              下一章 →
            </button>
            <Link href={`/projects/${id}/chapters`} className="btn-quiet btn-sm" title="所有章节列表">
              目录
            </Link>
            <Link
              href={`/read/${id}?chapter=${idx}`}
              className="btn-quiet btn-sm"
              title="沉浸式阅读与手改这一章"
            >
              阅读
            </Link>
            <button
              className="btn-quiet btn-sm"
              onClick={() => void retitle()}
              disabled={busy !== "" || !ch?.content}
              title="让模型给这一章起一个短标题（没配模型时按章纲自动整理）"
            >
              {busy === "retitle" ? "改名中…" : "重构标题"}
            </button>
            <button
              className="btn-secondary btn-sm"
              onClick={generate}
              disabled={busy !== ""}
              title={
                ch?.content
                  ? "重新生成会把右侧质量面板里没达成的项（门禁失败、章纲必达点、规则冲突、结算偏差）写进要求"
                  : "按本章章纲与上下文生成正文"
              }
            >
              {busy === "generate" ? "生成中…" : ch?.content ? "重新生成" : "生成本章"}
            </button>
            <button className="btn-secondary btn-sm" onClick={deslop} disabled={busy !== "" || !ch?.content}>
              {busy === "deslop" ? "改写中…" : "去 AI 味"}
            </button>
            <button className="btn-primary btn-sm" onClick={save} disabled={busy !== "" || !dirty}>
              {busy === "save" ? "保存中…" : "保存"}
            </button>
          </>
        }
      />

      {(error || notice) && (
        <div className="mb-4 space-y-2">
          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-danger/35 bg-danger/10 px-4 py-2.5 text-small text-danger">
              <span aria-hidden="true">✕</span>
              <span className="min-w-0">{error}</span>
            </div>
          )}
          {notice && (
            <div className="flex items-start gap-2 rounded-lg border border-ok/35 bg-ok/10 px-4 py-2.5 text-small text-ok">
              <span aria-hidden="true">✓</span>
              <span className="min-w-0">{notice}</span>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        {/* ================= 正文：第一视觉重心 ================= */}
        <section className="min-w-0">
          <div className="mx-auto w-full max-w-reading">
            <Panel
              title="正文"
              desc={<span className="tabular-nums">{words.toLocaleString("zh-CN")} 字</span>}
              actions={
                busy === "save" ? (
                  <span className="badge-primary">保存中…</span>
                ) : dirty ? (
                  <span className="badge-warn">未保存</span>
                ) : ch ? (
                  <span className="badge-muted">已保存</span>
                ) : undefined
              }
              bodyClass="panel-body"
            >
              <textarea
                ref={taRef}
                className="input prose-body min-h-[560px] w-full resize-y p-4 leading-[1.9]"
                value={draft}
                placeholder="点右上角「生成本章」，或直接在这里写。"
                onChange={(e) => {
                  setDraft(e.target.value);
                  setDirty(true);
                }}
                spellCheck={false}
              />
            </Panel>
          </div>
        </section>

        {/* ================= 右栏：设定 / 工具 / 台账 ================= */}
        <aside className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <button
              className="btn-secondary btn-sm"
              onClick={() => void goTo(-1)}
              disabled={idxNum <= 1 || busy !== ""}
              title="上一章（Alt + ←）"
            >
              ← 上一章
            </button>
            <span className="text-2xs tabular-nums text-faint">第 {idxNum} 章</span>
            <button
              className="btn-secondary btn-sm"
              onClick={() => void goTo(1)}
              disabled={busy !== ""}
              title="下一章（Alt + →）"
            >
              下一章 →
            </button>
          </div>

          {data?.outline && (
            <Panel
              title={data.outline.isFinale ? "本章设定 · 大结局" : "本章设定"}
              desc={`章纲 · ${OUTLINE_STATUS_LABEL[data.outline.status] ?? "已就绪"} · 预算 ${data.outline.wordBudget} 字`}
              bodyClass="panel-body-tight"
            >
              <p className="text-small leading-relaxed text-ink2">{data.outline.goal}</p>
              {data.outline.cast.length > 0 && (
                <div className="mt-3">
                  <div className="text-2xs text-faint">出场人物</div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {data.outline.cast.map((c) => (
                      <span key={c} className="chip">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {data.outline.mustHit.length > 0 && (
                <div className="inset mt-3 px-3 py-2.5">
                  <div className="text-2xs text-faint">必达点</div>
                  <ul className="mt-1.5 space-y-1">
                    {data.outline.mustHit.slice(0, 4).map((m, i) => (
                      <li key={i} className="flex gap-1.5 text-micro leading-relaxed text-ink2">
                        <span className="text-ok" aria-hidden="true">
                          ✓
                        </span>
                        <span className="min-w-0">{m}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {data.outline.hookType && (
                <div className="mt-3">
                  <span className="badge-warn">断章 · {data.outline.hookType}</span>
                  {data.outline.hookText && (
                    <p className="mt-1.5 text-micro leading-relaxed text-muted">{data.outline.hookText}</p>
                  )}
                </div>
              )}
            </Panel>
          )}

          <div className="grid grid-cols-3 gap-1 rounded-lg border border-line bg-surface2 p-1">
            <button
              className={`h-8 rounded-md text-micro transition-colors ${
                tab === "quality" ? "bg-elevated text-ink" : "text-muted hover:text-ink"
              }`}
              onClick={() => setTab("quality")}
            >
              质量
            </button>
            <button
              className={`h-8 rounded-md text-micro transition-colors ${
                tab === "context" ? "bg-elevated text-ink" : "text-muted hover:text-ink"
              }`}
              onClick={() => {
                setTab("context");
                if (!ctx && !ctxBusy) void loadContext();
              }}
            >
              上下文
            </button>
            <button
              className={`h-8 rounded-md text-micro transition-colors ${
                tab === "notes" ? "bg-elevated text-ink" : "text-muted hover:text-ink"
              }`}
              onClick={() => {
                setTab("notes");
                void loadNotes();
              }}
            >
              意见{notes.some((n) => n.status === "located" || n.status === "partial") ? " ·" : ""}
            </button>
          </div>

          {tab === "quality" ? (
            <>
              {data?.ruleIssues && data.ruleIssues.length > 0 && (
                <Panel
                  title="规则自检"
                  desc="不调模型，只核对数值算术、物品复得、任务重复、别名与倒计时。修复走定点补丁，改不动会回滚。"
                  actions={<span className="badge-warn">{data.ruleIssues.length} 处冲突</span>}
                  bodyClass="panel-body-tight"
                >
                  <div className="space-y-1.5">
                    {data.ruleIssues.slice(0, 6).map((r, i) => (
                      <div key={i} className="text-micro leading-relaxed text-warn">
                        · {r.type}：{r.description}
                      </div>
                    ))}
                  </div>
                  <button
                    className="btn-primary btn-sm mt-3 w-full"
                    disabled={ruleBusy}
                    onClick={() => void fixRules()}
                  >
                    {ruleBusy ? "修复中…" : "一键修复本章规则冲突"}
                  </button>
                </Panel>
              )}

              <Panel
                title="质量门禁"
                desc={data?.quality ? `最近体检 · ${gates.length} 条门禁` : "生成正文后自动跑 12 条门禁"}
                actions={
                  <>
                    {data?.quality && (
                      <span
                        className={
                          data.quality.verdict === "pass"
                            ? "badge-ok"
                            : data.quality.verdict === "warn"
                              ? "badge-warn"
                              : "badge-danger"
                        }
                      >
                        {data.quality.verdict === "pass"
                          ? "通过"
                          : data.quality.verdict === "warn"
                            ? "有提醒"
                            : "未通过"}
                      </span>
                    )}
                    <button
                      className="btn-quiet btn-sm"
                      onClick={recheck}
                      disabled={rechecking || dirty || !ch?.content}
                      title={
                        dirty
                          ? "先保存当前修改再体检"
                          : !ch?.content
                            ? "还没有正文"
                            : "按当前已保存正文重跑 12 条门禁"
                      }
                    >
                      {rechecking ? "体检中…" : "重新体检"}
                    </button>
                  </>
                }
                bodyClass="panel-body-tight"
              >
                {gates.length === 0 ? (
                  <p className="text-micro text-faint">还没有体检数据，生成后自动跑</p>
                ) : (
                  <div className="space-y-1.5">
                    {gates.map((g) => (
                      <div key={g.key} className="flex items-start gap-2">
                        <span
                          className={
                            g.status === "pass"
                              ? "text-ok"
                              : g.status === "fail"
                                ? g.level === "error"
                                  ? "text-danger"
                                  : "text-warn"
                                : "text-faint"
                          }
                        >
                          {g.status === "pass" ? "✓" : g.status === "fail" ? "✕" : "–"}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2 text-micro">
                            <span className="text-muted">{g.name}</span>
                            <span className="shrink-0 tabular-nums text-faint">{g.value}</span>
                          </div>
                          {g.status === "fail" && g.detail && (
                            <div className="text-2xs leading-relaxed text-faint">{g.detail}</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {gates.some((g) => g.status === "fail") && (
                  <>
                    <p className="mt-2 text-2xs leading-relaxed text-faint">
                      重新生成会把这里没过的项写进要求，让模型重写时逐条兑现。
                    </p>
                    <button
                      className="btn-secondary btn-sm mt-2 w-full"
                      onClick={fixBySuggestions}
                      disabled={busy !== "" || dirty}
                      title={dirty ? "先保存当前修改，再按建议修改" : "把失败项回喂模型，只修这些问题"}
                    >
                      {busy === "fix" ? "按建议修改中…" : "按建议修改失败项"}
                    </button>
                  </>
                )}
                {deslopDiff && (
                  <div className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-micro text-ok">
                    去 AI 味：{deslopDiff.before} → {deslopDiff.after} 处
                  </div>
                )}
              </Panel>
            </>
          ) : tab === "context" ? (
            <Panel
              title="上下文"
              desc={ctx ? `约 ${ctx.estTokens} tokens · 纯规则组装，不调模型` : "纯规则组装，不调模型"}
              actions={
                <button className="btn-quiet btn-sm" onClick={loadContext} disabled={ctxBusy}>
                  {ctxBusy ? "组装中…" : "刷新"}
                </button>
              }
              bodyClass="panel-body-tight"
            >
              {ctxError && (
                <div className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-micro text-danger">
                  {ctxError}
                </div>
              )}
              {ctx?.missing && ctx.missing.length > 0 && (
                <div className="mb-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-micro text-warn">
                  缺少：{ctx.missing.join("、")}——生成会按降级处理
                </div>
              )}
              {ctx && (
                <>
                  <div className="space-y-1.5">
                    {ctx.segments.map((s) => (
                      <div key={s.key} className="inset px-3 py-2.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-micro text-ink">{s.label}</span>
                          <span className="shrink-0 text-2xs tabular-nums text-faint">
                            {s.chars} 字 · {s.tokens} tok
                          </span>
                        </div>
                        {s.note && <div className="mt-1 text-2xs text-warn">{s.note}</div>}
                        {s.dropped && <div className="mt-1 text-2xs text-faint">已裁剪</div>}
                      </div>
                    ))}
                  </div>
                  <details className="mt-3">
                    <summary className="cursor-pointer text-micro text-primary">查看完整提示词</summary>
                    <div className="mt-2 space-y-2">
                      <div>
                        <div className="text-2xs text-faint">system</div>
                        <pre className="inset mt-1 max-h-56 overflow-auto whitespace-pre-wrap p-3 text-2xs leading-relaxed text-muted">
                          {ctx.system}
                        </pre>
                      </div>
                      <div>
                        <div className="text-2xs text-faint">user</div>
                        <pre className="inset mt-1 max-h-56 overflow-auto whitespace-pre-wrap p-3 text-2xs leading-relaxed text-muted">
                          {ctx.user}
                        </pre>
                      </div>
                    </div>
                  </details>
                </>
              )}
            </Panel>
          ) : (
            <Panel title="人工意见" desc="本章及前后两章" bodyClass="panel-body-tight">
              <textarea
                className="input min-h-[72px] resize-y leading-relaxed"
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                placeholder="例：安神铃这时已经碎了，她不该还能用。"
              />
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-2xs text-faint">系统会先定位原文，再定点修改并复检</span>
                <button
                  className="btn-secondary btn-sm shrink-0"
                  onClick={submitNote}
                  disabled={notesBusy || noteInput.trim().length < 4}
                >
                  {notesBusy && !noteTask ? "定位中…" : "定位意见"}
                </button>
              </div>
              {noteError && (
                <div className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-micro text-danger">
                  {noteError}
                </div>
              )}
              <div className="mt-3 space-y-2">
                {notes.length === 0 && (
                  <p className="text-micro text-faint">还没有意见。写一条，系统会先定位到具体句子。</p>
                )}
                {notes.map((n) => (
                  <div key={n.id} className="inset p-4">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 text-small leading-relaxed text-ink">{n.instruction}</span>
                      <span className="shrink-0 text-2xs text-faint">{NOTE_STATUS[n.status] ?? n.status}</span>
                    </div>
                    {n.matches.length === 0 && (
                      <div className="mt-1.5 text-2xs text-faint">未定位到相关句子</div>
                    )}
                    {n.matches.map((m) => (
                      <div key={m.id} className="mt-2 rounded-lg border border-line bg-surface px-3 py-2.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-2xs text-muted">第 {m.chapters.join(" / ")} 章</span>
                          <span className="shrink-0 text-2xs text-faint">{NOTE_STATUS[m.status] ?? m.status}</span>
                        </div>
                        <div className="mt-1 text-2xs leading-relaxed text-ink2">
                          「{m.evidence[0]?.quote.slice(0, 90) ?? m.description}
                          {(m.evidence[0]?.quote.length ?? 0) > 90 ? "…" : ""}」
                        </div>
                        {m.result?.note && <div className="mt-1 text-2xs text-faint">{m.result.note}</div>}
                      </div>
                    ))}
                    <div className="mt-3 flex gap-2">
                      <button
                        className="btn-secondary btn-sm flex-1"
                        onClick={() => applyNote(n.id)}
                        disabled={notesBusy || n.status === "dismissed" || n.matches.length === 0}
                        title="定位到的每一处都会：模型改 → 独立复检 → 不过自动回滚"
                      >
                        {noteTask === n.id ? "修复中…" : "一键修复这条"}
                      </button>
                      <button className="btn-quiet btn-sm" onClick={() => dismissNote(n.id)} disabled={notesBusy}>
                        忽略
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}

          <Panel
            title="连续性"
            desc="章末对账 · 章纲声明值与单章规则"
            actions={
              data?.settle ? (
                <span
                  className={
                    data.settle.status === "unresolved"
                      ? "badge-warn"
                      : data.settle.status === "skipped"
                        ? "badge-muted"
                        : "badge-ok"
                  }
                >
                  {SETTLE_LABEL[data.settle.status] ?? data.settle.status}
                </span>
              ) : undefined
            }
            bodyClass="panel-body-tight"
          >
            <p className="text-micro leading-relaxed text-faint">
              写完自动把「章纲声明值 + 单章规则」对一遍；有偏差就定点补写一次，复抽确认；补不平会回滚并标为待处理。
            </p>
            {data?.settle ? (
              <div className="inset mt-3 p-4">
                {data.settle.note && <p className="text-micro leading-relaxed text-muted">{data.settle.note}</p>}
                {(settleOpenAll ? data.settle.drift : data.settle.drift.slice(0, 4)).map((d, i) => (
                  <div key={i} className="mt-1.5 flex gap-1.5 text-2xs leading-relaxed text-warn">
                    <span aria-hidden="true">·</span>
                    <span className="min-w-0">{d}</span>
                  </div>
                ))}
                {data.settle.drift.length > 4 && (
                  <button
                    className="mt-1.5 text-2xs text-primary hover:underline"
                    onClick={() => setSettleOpenAll((v) => !v)}
                  >
                    {settleOpenAll ? "收起" : `展开全部 ${data.settle.drift.length} 处`}
                  </button>
                )}
                <div className="mt-2 text-2xs text-faint">上次结算 {formatTime(data.settle.updatedAt)}</div>
                {settleHistory.length > 0 && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-2xs text-primary hover:underline">
                      结算历史（{settleHistory.length}）
                    </summary>
                    <div className="mt-1.5 space-y-1 border-l border-line pl-2.5">
                      {settleHistory.slice(0, 10).map((h, i) => (
                        <div key={i} className="text-2xs leading-relaxed text-faint">
                          <span>{formatTime(h.createdAt)}</span> ·{" "}
                          <span className={h.status === "unresolved" ? "text-warn" : "text-muted"}>
                            {SETTLE_LABEL[h.status] ?? h.status}
                          </span>
                          {h.note ? ` · ${h.note.slice(0, 60)}` : ""}
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ) : (
              <p className="mt-3 text-micro text-faint">还没有结算记录；批量生成时会自动结算。</p>
            )}
            <button
              className="btn-secondary btn-sm mt-3 w-full"
              onClick={settleNow}
              disabled={settling || busy !== "" || dirty || !ch?.content}
              title={
                dirty
                  ? "先保存当前修改再结算"
                  : !ch?.content
                    ? "还没有正文"
                    : "抽状态卡 → 对账 → 必要时补写 → 复抽确认"
              }
            >
              {settling ? "结算中…" : "立即结算"}
            </button>
          </Panel>

          <Panel
            title="数值台账"
            desc="本章字数与预算"
            actions={
              data?.budget ? (
                <span className={data.budget.over ? "badge-warn" : "badge-muted"}>
                  <span className="tabular-nums">{ch?.wordCount ?? 0}</span> / {data.budget.softMax}
                </span>
              ) : undefined
            }
            bodyClass="panel-body-tight"
          >
            {data?.budget ? (
              <>
                <div className="inset px-4 py-2.5">
                  <MetaRow label="目标字数">
                    <span className="tabular-nums">{data.budget.target}</span> 字
                  </MetaRow>
                  <MetaRow label="允许区间">
                    <span className="tabular-nums">
                      {data.budget.softMin}–{data.budget.softMax}
                    </span>{" "}
                    字
                  </MetaRow>
                  <MetaRow label="硬上限">
                    <span className="tabular-nums">{data.budget.hardMax}</span> 字
                  </MetaRow>
                  <MetaRow label="当前正文">
                    <span className="tabular-nums">{ch?.wordCount ?? 0}</span> 字
                  </MetaRow>
                </div>
                <p className="mt-2 text-micro leading-relaxed text-faint">
                  超过 {data.budget.hardMax} 会由模型整章压缩（保留数字与专名，不删情节）。
                </p>
                <div className="mt-3 flex flex-col gap-2">
                  {data.budget.over && (
                    <button
                      className="btn-secondary btn-sm w-full"
                      onClick={trimNow}
                      disabled={trimming || busy !== "" || dirty}
                      title={dirty ? "先保存当前修改再压缩" : "让模型压缩到预算内，失败保留原文"}
                    >
                      {trimming ? "压缩中…" : "压缩到预算"}
                    </button>
                  )}
                  <button
                    className="btn-quiet btn-sm w-full"
                    onClick={cleanMarkdown}
                    disabled={cleaning || busy !== "" || dirty}
                    title={
                      dirty
                        ? "先保存当前修改再清洗"
                        : "清洗正文：markdown 标记、U+FFFD 乱码（显示成 ◆ 或 �）、整段复读；不改写文字"
                    }
                  >
                    {cleaning ? "清洗中…" : "清洗正文"}
                  </button>
                </div>
              </>
            ) : (
              <p className="text-micro text-faint">还没有字数预算。</p>
            )}
          </Panel>

          {data?.summary && (
            <Panel title="剧情线" desc="本章摘要 · 续写衔接用" bodyClass="panel-body-tight">
              <div className="inset p-4">
                <p className="text-small leading-relaxed text-ink">{data.summary.l1}</p>
                {data.summary.mood && (
                  <div className="mt-2">
                    <span className="chip">{data.summary.mood}</span>
                  </div>
                )}
              </div>
              <p className="mt-3 max-h-40 overflow-auto text-micro leading-relaxed text-muted">{data.summary.l2}</p>
            </Panel>
          )}
        </aside>
      </div>
    </main>
  );
}
