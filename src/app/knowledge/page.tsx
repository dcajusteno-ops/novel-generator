"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GENRE_FAMILIES } from "@/core/craft/genres.ts";
import { EmptyState, MetaRow, PageHeader, Panel, Stat } from "@/components/ui/primitives";

type CraftKind = "methodology" | "case" | "fragment" | "asset" | "template";
type CraftStatus = "active" | "archived";

interface Doc {
  id: string;
  kind: CraftKind;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  channel: string;
  genre: string;
  stage: string;
  source: string;
  sourceRef: string;
  status: CraftStatus;
  importance: number;
  locked: boolean;
  usageCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface Stats {
  total: number;
  byKind: Record<string, number>;
  bySource: Record<string, number>;
  archived: number;
  locked: number;
}

interface Labels {
  kinds: Record<string, string>;
  stages: Record<string, string>;
  sources: Record<string, string>;
  statuses: Record<string, string>;
}

interface ListPayload {
  docs: Doc[];
  total: number;
  stats: Stats;
  labels: Labels;
}

interface PreviewPayload {
  hits: { id: string; kind: string; title: string; stage: string; source: string; importance: number; summary: string }[];
  block: string;
  chars: number;
  /** 语义能力状态：向量器（未配置为 null）+ 是否启用 LLM 重排 */
  semantic: { model: string; dim: number; real: boolean } | null;
  rerank: boolean;
}

interface CraftJobView {
  id: string;
  kind: string;
  title: string;
  status: "running" | "done" | "failed" | "cancelled";
  progress: { message: string; done?: number; total?: number; current?: string } | null;
  result: { blocks?: number; created?: number; updated?: number; skipped?: number; failed?: number } | null;
  error: string;
  createdAt: number;
  updatedAt: number;
}

interface DcQueueItem {
  id: string;
  title: string;
  text: string;
  chars: number;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  created: number;
  updated: number;
  error?: string;
}

const PAGE = 40;
const MAX_BATCH_FILES = 20;

const KIND_ORDER: CraftKind[] = ["methodology", "case", "fragment", "asset", "template"];
const STAGE_ORDER = ["any", "brief", "overview", "outline", "volume", "opening", "chapter.outline", "chapter"];
const CHANNELS = ["", "男频", "女频"];

const FALLBACK_KINDS: Record<string, string> = {
  methodology: "方法论",
  case: "拆书案例",
  fragment: "素材片段",
  asset: "设定资产",
  template: "题材模板",
};
const FALLBACK_STAGES: Record<string, string> = {
  "": "通用",
  any: "通用",
  brief: "立项",
  overview: "总览设定",
  outline: "全书大纲",
  volume: "卷纲",
  opening: "开篇三章",
  "chapter.outline": "章纲",
  chapter: "正文",
};
const FALLBACK_SOURCES: Record<string, string> = {
  manual: "手写",
  import: "导入",
  extract: "正文抽取",
  skills: "技能库",
  builtin: "内置",
  sync: "同步",
};

const EMPTY_FORM = {
  kind: "methodology" as CraftKind,
  title: "",
  summary: "",
  body: "",
  tags: "",
  channel: "",
  genre: "",
  stage: "any",
  importance: 3,
  locked: false,
  status: "active" as CraftStatus,
};
type FormState = typeof EMPTY_FORM;

function toForm(d: Doc): FormState {
  return {
    kind: d.kind,
    title: d.title,
    summary: d.summary,
    body: d.body,
    tags: d.tags.join("，"),
    channel: d.channel,
    genre: d.genre,
    stage: d.stage || "any",
    importance: d.importance,
    locked: d.locked,
    status: d.status,
  };
}

function splitTags(s: string): string[] {
  return s
    .split(/[,，、;；\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 20);
}

function Stars({ n }: { n: number }) {
  return (
    <span className="text-2xs tracking-tight text-warn" title={`重要度 ${n}/5`}>
      {"★".repeat(Math.max(0, Math.min(5, n)))}
      <span className="text-muted/25">{"★".repeat(Math.max(0, 5 - n))}</span>
    </span>
  );
}

async function readApi<T>(res: Response): Promise<T> {
  const json = (await res.json()) as { ok: boolean; data?: T; error?: { message?: string } };
  if (!json.ok || !json.data) throw new Error(json.error?.message ?? "请求失败");
  return json.data;
}

export default function CraftKnowledgePage() {
  const [data, setData] = useState<ListPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [q, setQ] = useState("");
  const [kind, setKind] = useState<CraftKind | "all">("all");
  const [stage, setStage] = useState("all");
  const [genre, setGenre] = useState("all");
  const [status, setStatus] = useState<CraftStatus | "all">("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"" | "seed" | "import" | "extract" | "export">("");

  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<"single" | "sections">("sections");
  const [importTitle, setImportTitle] = useState("");
  const [importText, setImportText] = useState("");
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractTitle, setExtractTitle] = useState("");
  const [extractText, setExtractText] = useState("");

  const [dcOpen, setDcOpen] = useState(false);
  const [dcTitle, setDcTitle] = useState("");
  const [dcChannel, setDcChannel] = useState("");
  const [dcGenre, setDcGenre] = useState("");
  const [dcUrl, setDcUrl] = useState("");
  const [dcText, setDcText] = useState("");
  const [dcSource, setDcSource] = useState<"text" | "url">("text");
  const [dcBusy, setDcBusy] = useState(false);
  const [dcError, setDcError] = useState<string | null>(null);
  const [dcJob, setDcJob] = useState<CraftJobView | null>(null);
  const [dcJobs, setDcJobs] = useState<CraftJobView[]>([]);
  const dcFileRef = useRef<HTMLInputElement | null>(null);
  const dcStopRef = useRef(false);
  const [pageNo, setPageNo] = useState(0);
  const [total, setTotal] = useState(0);
  const [dcQueue, setDcQueue] = useState<DcQueueItem[]>([]);

  const [previewStage, setPreviewStage] = useState("chapter");
  const [previewGenre, setPreviewGenre] = useState("");
  const [previewFocus, setPreviewFocus] = useState("");
  const [preview, setPreview] = useState<PreviewPayload | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const labels = data?.labels ?? {
    kinds: FALLBACK_KINDS,
    stages: FALLBACK_STAGES,
    sources: FALLBACK_SOURCES,
    statuses: { active: "启用", archived: "归档" },
  };

  const load = useCallback(
    async (opts: { q?: string; kind?: string; stage?: string; status?: string; genre?: string; page?: number } = {}) => {
      const page = Math.max(0, opts.page ?? 0);
      const search = new URLSearchParams();
      const qv = opts.q ?? q;
      const kv = opts.kind ?? kind;
      const sv = opts.stage ?? stage;
      const stv = opts.status ?? status;
      const gv = opts.genre ?? genre;
      if (qv.trim()) search.set("q", qv.trim());
      if (kv && kv !== "all") search.set("kind", kv);
      if (sv && sv !== "all") search.set("stage", sv);
      if (stv && stv !== "all") search.set("status", stv);
      if (gv && gv !== "all") search.set("genre", gv);
      search.set("limit", String(PAGE));
      if (page > 0) search.set("offset", String(page * PAGE));
      const res = await fetch(`/api/craft?${search.toString()}`, { cache: "no-store" });
      const payload = await readApi<ListPayload>(res);
      setData(payload);
      setTotal(payload.total ?? payload.docs.length);
      setPageNo(page);
      return payload;
    },
    [q, kind, stage, status, genre],
  );

  const goPage = useCallback(
    (page: number) => {
      void load({ q, kind, stage, status, genre, page }).catch((e: Error) => setError(e.message));
    },
    [load, q, kind, stage, status, genre],
  );

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await load({ q: "", kind: "all", stage: "all", status: "all" });
      } catch (e) {
        if (alive) setError((e as Error).message);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // 首屏只加载一次；筛选由按钮/回车触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const docs = data?.docs ?? [];
  const selectedDoc = useMemo(() => docs.find((d) => d.id === selected) ?? null, [docs, selected]);

  const pick = (d: Doc) => {
    setSelected(d.id);
    setForm(toForm(d));
    setDirty(false);
    setCreating(false);
    setFormError(null);
  };

  const startNew = () => {
    setSelected(null);
    setCreating(true);
    setForm(EMPTY_FORM);
    setDirty(false);
    setFormError(null);
  };

  const save = async () => {
    if (!form.title.trim()) {
      setFormError("标题不能为空");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const body = {
        kind: form.kind,
        title: form.title.trim(),
        summary: form.summary,
        body: form.body,
        tags: splitTags(form.tags),
        channel: form.channel,
        genre: form.genre.trim(),
        stage: form.stage,
        importance: form.importance,
        locked: form.locked,
        status: form.status,
      };
      if (creating) {
        const res = await fetch("/api/craft", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const created = await readApi<{ doc: Doc; warning?: string }>(res);
        setNotice(created.warning ? `已创建（${created.warning}）` : "已创建");
        setCreating(false);
        await load();
        setSelected(created.doc.id);
        setForm(toForm(created.doc));
        setDirty(false);
      } else if (selected) {
        const res = await fetch(`/api/craft/${selected}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const updated = await readApi<{ doc: Doc }>(res);
        setNotice("已保存");
        await load();
        setForm(toForm(updated.doc));
        setDirty(false);
      }
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selected) return;
    if (!(await dialogConfirm(`删除「${selectedDoc?.title ?? "该条目"}」？不可恢复。`))) return;
    setSaving(true);
    setFormError(null);
    try {
      const res = await fetch(`/api/craft/${selected}`, { method: "DELETE" });
      await readApi<{ removed: boolean }>(res);
      setNotice("已删除");
      setSelected(null);
      setForm(EMPTY_FORM);
      setDirty(false);
      await load();
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const seed = async () => {
    setBusy("seed");
    setError(null);
    try {
      const res = await fetch("/api/craft/seed", { method: "POST" });
      const r = await readApi<{ seeded: { created: number; updated: number; total: number; skills: number; recipes: number; categories: number; methods: number } }>(res);
      setNotice(`已播种：技能 ${r.seeded.skills} 节 · 配方 ${r.seeded.recipes} 个 · 分类 ${r.seeded.categories} 个 · 网文方法论 ${r.seeded.methods} 条（新增 ${r.seeded.created}，更新 ${r.seeded.updated}）`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const doImport = async () => {
    if (!importText.trim()) {
      setFormError("导入内容为空");
      return;
    }
    setBusy("import");
    setFormError(null);
    try {
      const res = await fetch("/api/craft/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: importText,
          mode: importMode,
          title: importTitle.trim() || undefined,
          kind: form.kind,
          stage: form.stage,
        }),
      });
      const r = await readApi<{ created: number; docs: Doc[] }>(res);
      setNotice(`已导入 ${r.created} 条`);
      setImportOpen(false);
      setImportText("");
      setImportTitle("");
      await load();
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const doExtract = async () => {
    if (extractText.trim().length < 40) {
      setFormError("抽取内容太短（至少 40 字）");
      return;
    }
    setBusy("extract");
    setFormError(null);
    setNotice("正在调用模型提炼，请稍候…");
    try {
      const res = await fetch("/api/craft/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: extractText, title: extractTitle.trim() || undefined }),
      });
      const r = await readApi<{ created: number; skipped: number; failed: number; batches: number; docs: Doc[] }>(res);
      setNotice(`提炼完成：新增 ${r.created} 条，跳过 ${r.skipped} 条${r.failed ? `，${r.failed} 段失败` : ""}`);
      setExtractOpen(false);
      setExtractText("");
      setExtractTitle("");
      await load();
    } catch (e) {
      setNotice(null);
      setFormError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const doExport = () => {
    window.open("/api/craft/export", "_blank");
  };

  const importJson = async (file: File) => {
    setBusy("import");
    setError(null);
    try {
      const text = await file.text();
      const bundle = JSON.parse(text) as unknown;
      const res = await fetch("/api/craft/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bundle }),
      });
      const r = await readApi<{ created: number; updated: number; skipped: number }>(res);
      setNotice(`导入完成：新增 ${r.created}，更新 ${r.updated}，跳过 ${r.skipped}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const runPreview = async () => {
    setPreviewBusy(true);
    setError(null);
    try {
      const search = new URLSearchParams({ stage: previewStage, focus: previewFocus, maxChars: "700" });
      if (previewGenre.trim()) search.set("genre", previewGenre.trim());
      const res = await fetch(`/api/craft/preview?${search.toString()}`, { cache: "no-store" });
      setPreview(await readApi<PreviewPayload>(res));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPreviewBusy(false);
    }
  };

  const fetchJob = useCallback(async (id: string): Promise<CraftJobView> => {
    const res = await fetch(`/api/craft/deconstruct?jobId=${encodeURIComponent(id)}`, { cache: "no-store" });
    return readApi<CraftJobView>(res);
  }, []);

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetch("/api/craft/deconstruct", { cache: "no-store" });
      const r = await readApi<{ jobs: CraftJobView[] }>(res);
      setDcJobs(r.jobs);
    } catch {
      /* 历史任务列表失败不影响拆书 */
    }
  }, []);

  const openDeconstruct = () => {
    setDcOpen(true);
    setDcError(null);
    void loadJobs();
  };

  const submitDeconstruct = async () => {
    if (!dcTitle.trim()) {
      setDcError("请先填参考书名");
      return;
    }
    if (dcSource === "text" && dcText.replace(/\s+/g, "").length < 500) {
      setDcError("正文太短（至少 500 字）；粘一章或几章都行");
      return;
    }
    if (dcSource === "url" && !/^https?:\/\//i.test(dcUrl.trim())) {
      setDcError("链接必须以 http:// 或 https:// 开头");
      return;
    }
    setDcBusy(true);
    setDcError(null);
    try {
      const res = await fetch("/api/craft/deconstruct", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: dcTitle.trim(),
          channel: dcChannel,
          genre: dcGenre.trim(),
          text: dcSource === "text" ? dcText : undefined,
          url: dcSource === "url" ? dcUrl.trim() : undefined,
        }),
      });
      const r = await readApi<{ jobId: string; note: string }>(res);
      setNotice(r.note);
      setDcJob(await fetchJob(r.jobId));
      void loadJobs();
    } catch (e) {
      setDcError((e as Error).message);
    } finally {
      setDcBusy(false);
    }
  };

  const cancelDeconstruct = async () => {
    if (!dcJob) return;
    try {
      await fetch(`/api/craft/deconstruct?jobId=${encodeURIComponent(dcJob.id)}`, { method: "DELETE" });
      setNotice("已请求取消，当前块结束后停止");
    } catch {
      /* 忽略 */
    }
  };

  const patchQueue = useCallback((id: string, patch: Partial<DcQueueItem>) => {
    setDcQueue((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  }, []);

  const runQueue = useCallback(
    async (items: DcQueueItem[]) => {
      dcStopRef.current = false;
      setDcBusy(true);
      setDcError(null);
      for (const item of items) {
        if (dcStopRef.current) {
          patchQueue(item.id, { status: "cancelled" });
          continue;
        }
        patchQueue(item.id, { status: "running" });
        try {
          const res = await fetch("/api/craft/deconstruct", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: item.title, channel: dcChannel, genre: dcGenre.trim(), text: item.text }),
          });
          const r = await readApi<{ jobId: string }>(res);
          let settled = false;
          while (!settled) {
            await new Promise((resolve) => setTimeout(resolve, 2500));
            if (dcStopRef.current) {
              await fetch(`/api/craft/deconstruct?jobId=${encodeURIComponent(r.jobId)}`, { method: "DELETE" });
            }
            const job = await fetchJob(r.jobId);
            setDcJob(job);
            if (job.status === "done") {
              patchQueue(item.id, {
                status: "done",
                created: job.result?.created ?? 0,
                updated: job.result?.updated ?? 0,
              });
              settled = true;
            } else if (job.status === "failed") {
              patchQueue(item.id, { status: "failed", error: job.error || "拆书失败" });
              settled = true;
            } else if (job.status === "cancelled") {
              patchQueue(item.id, { status: "cancelled" });
              settled = true;
            }
          }
        } catch (e) {
          patchQueue(item.id, { status: "failed", error: (e as Error).message });
        }
      }
      setDcBusy(false);
      await load();
      void loadJobs();
    },
    [dcChannel, dcGenre, fetchJob, patchQueue, load, loadJobs],
  );

  const enqueueFiles = async (files: FileList | File[]) => {
    const list = Array.from(files).slice(0, MAX_BATCH_FILES);
    if (list.length === 0) return;
    setDcError(null);
    setDcBusy(true);
    const items: DcQueueItem[] = [];
    for (const f of list) {
      try {
        const text = await f.text();
        if (text.replace(/\s+/g, "").length < 500) {
          setDcError(`${f.name} 少于 500 字，已跳过`);
          continue;
        }
        items.push({
          id: `${f.name}-${Date.now()}-${items.length}`,
          title: f.name.replace(/\.(txt|md)$/i, ""),
          text,
          chars: text.length,
          status: "queued",
          created: 0,
          updated: 0,
        });
      } catch (e) {
        setDcError(`${f.name} 读取失败：${(e as Error).message}`);
      }
    }
    if (items.length === 0) {
      setDcBusy(false);
      return;
    }
    setDcQueue((prev) => [...items, ...prev].slice(0, MAX_BATCH_FILES));
    await runQueue(items);
  };

  const stopQueue = () => {
    dcStopRef.current = true;
    setNotice("已请求停止，当前块结束后停下");
  };

  const readTxtFile = async (file: File) => {
    try {
      const text = await file.text();
      setDcText(text);
      setDcSource("text");
      if (!dcTitle.trim()) setDcTitle(file.name.replace(/\.txt$/i, ""));
    } catch (e) {
      setDcError((e as Error).message);
    }
  };

  useEffect(() => {
    if (!dcJob || dcJob.status !== "running") return;
    let alive = true;
    const t = setInterval(() => {
      void (async () => {
        try {
          const job = await fetchJob(dcJob.id);
          if (!alive) return;
          setDcJob(job);
          if (job.status === "running") return;
          void loadJobs();
          const r = job.result ?? {};
          if (job.status === "done") {
            setNotice(
              `拆书完成：《${job.title}》${r.blocks ?? 0} 块 · 新增 ${r.created ?? 0} 条 · 更新 ${r.updated ?? 0} 条${
                r.failed ? ` · ${r.failed} 块失败` : ""
              }`,
            );
            void load();
          } else if (job.status === "failed") {
            setNotice(`拆书失败：${job.error || "未知错误"}`);
          } else {
            setNotice("已停止拆书");
          }
        } catch {
          /* 下一轮再试 */
        }
      })();
    }, 2500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [dcJob, fetchJob, load, loadJobs]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const stats = data?.stats;

  const docsByKind = useMemo(() => {
    const map = new Map<string, Doc[]>();
    for (const k of KIND_ORDER) map.set(k, []);
    for (const d of docs) {
      const arr = map.get(d.kind);
      if (arr) arr.push(d);
      else map.set(d.kind, [d]);
    }
    return map;
  }, [docs]);

  const filterRow = (active: boolean) =>
    `flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-small transition-colors ${
      active ? "text-ink" : "text-muted hover:bg-elevated/70 hover:text-ink"
    }`;
  const filterDot = (active: boolean) => `dot ${active ? "bg-primary" : "bg-lineStrong"}`;
  const docRow = (active: boolean) =>
    `relative flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
      active ? "bg-primary/10 text-ink" : "text-muted hover:bg-elevated/70 hover:text-ink"
    }`;
  const pickKind = (next: CraftKind | "all") => {
    setKind(next);
    void load({ q, kind: next, stage, status, genre });
  };
  const stageText = (s: string) => labels.stages[s] ?? FALLBACK_STAGES[s] ?? s ?? "通用";

  return (
    <main className="page">
      <PageHeader
        kicker="全局 · 写作知识库"
        title="写作知识库"
        desc="所有书共用：写作方法论、拆书案例、可复用素材、设定资产、题材模板。生成立项 / 大纲 / 章纲 / 正文时，会按阶段与本书题材自动挑几条注入，只借鉴结构，不照抄句子。"
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button className="btn-secondary btn-sm" onClick={seed} disabled={busy !== ""}>
              {busy === "seed" ? "播种中…" : "播种内置"}
            </button>
            <button className="btn-secondary btn-sm" onClick={() => setImportOpen(true)} disabled={busy !== ""}>
              粘贴导入
            </button>
            <button className="btn-secondary btn-sm" onClick={() => fileRef.current?.click()} disabled={busy !== ""}>
              导入 JSON
            </button>
            <button className="btn-secondary btn-sm" onClick={doExport} disabled={busy !== ""}>
              导出
            </button>
            <button className="btn-primary btn-sm" onClick={startNew}>
              新建条目
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void importJson(f);
                e.target.value = "";
              }}
            />
          </div>
        }
      />

      {(error || notice) && (
        <div
          className={`mt-4 rounded-lg border px-4 py-2.5 text-small ${
            error ? "border-danger/30 bg-danger/10 text-danger" : "border-ok/30 bg-ok/10 text-ok"
          }`}
        >
          {error ?? notice}
        </div>
      )}

      <div className="mt-5 grid gap-4 xl:grid-cols-[260px_minmax(0,1fr)_340px]">
        <Panel
          title="文档树"
          desc={`共 ${total} 条 · 本页 ${docs.length}`}
          className="flex h-[calc(100vh-280px)] min-h-[560px] flex-col overflow-hidden"
          bodyClass="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
        >
          <div className="space-y-2 border-b border-line p-3">
            <input
              className="input"
              placeholder="搜索标题 / 正文 / 标签…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void load({ q, kind, stage, status, genre });
              }}
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                className="input"
                value={stage}
                onChange={(e) => {
                  setStage(e.target.value);
                  void load({ stage: e.target.value });
                }}
              >
                <option value="all">全部阶段</option>
                {STAGE_ORDER.map((s) => (
                  <option key={s} value={s}>
                    {labels.stages[s] ?? s}
                  </option>
                ))}
              </select>
              <select
                className="input"
                value={status}
                onChange={(e) => {
                  const v = e.target.value as CraftStatus | "all";
                  setStatus(v);
                  void load({ status: v });
                }}
              >
                <option value="all">全部状态</option>
                <option value="active">启用</option>
                <option value="archived">归档</option>
              </select>
            </div>
            <select
              className="input"
              value={genre}
              onChange={(e) => {
                setGenre(e.target.value);
                void load({ genre: e.target.value });
              }}
              title="按题材家族筛选"
            >
              <option value="all">全部题材</option>
              {GENRE_FAMILIES.map((f) => (
                <option key={f.family} value={f.family}>
                  {f.channel ? `${f.channel} · ` : ""}
                  {f.family}
                </option>
              ))}
            </select>
            <button className="btn-secondary btn-sm w-full" onClick={() => void load({ q, kind, stage, status, genre })}>
              搜索
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <button className={filterRow(kind === "all")} onClick={() => pickKind("all")}>
              <span className={filterDot(kind === "all")} />
              <span className="truncate">全部条目</span>
              <span className="ml-auto text-micro tabular-nums text-faint">{stats?.total ?? 0}</span>
            </button>

            {KIND_ORDER.map((k) => (
              <div key={k} className="mt-2">
                <button className={filterRow(kind === k)} onClick={() => pickKind(k)}>
                  <span className={filterDot(kind === k)} />
                  <span className="truncate">{labels.kinds[k] ?? FALLBACK_KINDS[k] ?? k}</span>
                  <span className="ml-auto text-micro tabular-nums text-faint">{stats?.byKind[k] ?? 0}</span>
                </button>
                <div className="mt-0.5 space-y-0.5 pl-3">
                  {(docsByKind.get(k) ?? []).map((d) => (
                    <button key={d.id} className={docRow(selected === d.id)} onClick={() => pick(d)}>
                      {selected === d.id && <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" />}
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="line-clamp-1 text-small text-ink">{d.title}</span>
                          {d.locked && <span className="shrink-0 text-2xs text-warn">锁</span>}
                          <Stars n={d.importance} />
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-faint">
                          <span>{stageText(d.stage)}</span>
                          {d.channel && <span>· {d.channel}</span>}
                          {d.genre && <span className="truncate">· {d.genre}</span>}
                          {d.usageCount > 0 && <span className="tabular-nums">· 用过 {d.usageCount} 次</span>}
                        </span>
                      </span>
                    </button>
                  ))}
                  {(docsByKind.get(k) ?? []).length === 0 && (
                    <p className="px-2.5 py-1 text-2xs text-faint">本页无条目</p>
                  )}
                </div>
              </div>
            ))}

            {!loading && docs.length === 0 && (
              <div className="p-3">
                <EmptyState
                  title="还没有条目"
                  desc="点「播种内置」导入技能库与题材配方，或「新建条目」写第一条。"
                  action={
                    <button className="btn-primary btn-sm" onClick={startNew}>
                      新建条目
                    </button>
                  }
                />
              </div>
            )}
          </div>

          {total > PAGE && (
            <div className="flex items-center justify-between border-t border-line px-3 py-2 text-micro text-faint">
              <button className="btn-quiet btn-sm" disabled={pageNo === 0} onClick={() => goPage(pageNo - 1)}>
                上一页
              </button>
              <span className="tabular-nums">
                {pageNo * PAGE + 1}–{Math.min(total, (pageNo + 1) * PAGE)} / 共 {total}
              </span>
              <button className="btn-quiet btn-sm" disabled={(pageNo + 1) * PAGE >= total} onClick={() => goPage(pageNo + 1)}>
                下一页
              </button>
            </div>
          )}
        </Panel>

        <section className="panel flex h-[calc(100vh-280px)] min-h-[560px] flex-col overflow-hidden">
          {!creating && !selectedDoc ? (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
              <EmptyState
                title="选择左侧条目查看 / 编辑"
                desc="「方法论」写可迁移的写法（开篇、钩子、节奏、对话）；「拆书案例」写某段文本为什么有效；「素材片段」存可复用的描写句式；「设定资产」存人设 / 势力 / 金手指模板；「题材模板」存套路、爽点、禁忌。"
                action={
                  <button className="btn-primary btn-sm" onClick={startNew}>
                    新建条目
                  </button>
                }
              />
            </div>
          ) : (
            <>
              <div className="panel-head">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="badge-muted">{labels.kinds[form.kind] ?? FALLBACK_KINDS[form.kind] ?? form.kind}</span>
                    <span className="badge-muted">{stageText(form.stage)}</span>
                    {form.status === "archived" && <span className="badge-warn">归档</span>}
                    {form.locked && <span className="badge-warn">锁定</span>}
                    {!creating && selectedDoc && (
                      <span className="text-2xs text-faint">
                        来源 {labels.sources[selectedDoc.source] ?? selectedDoc.source}
                        {selectedDoc.sourceRef ? ` · ${selectedDoc.sourceRef}` : ""}
                      </span>
                    )}
                  </div>
                  <h2 className="panel-title mt-1 truncate">{creating ? "新建条目" : form.title || "未命名条目"}</h2>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {(dirty || creating) && <span className="text-2xs text-warn">有未保存的修改</span>}
                  {!creating && (
                    <button
                      className="btn-quiet btn-sm text-danger hover:bg-danger/10"
                      onClick={remove}
                      disabled={saving}
                    >
                      删除
                    </button>
                  )}
                  <button
                    className="btn-secondary btn-sm"
                    onClick={() => {
                      setCreating(false);
                      setSelected(null);
                      setForm(EMPTY_FORM);
                      setDirty(false);
                    }}
                  >
                    关闭
                  </button>
                  <button className="btn-primary btn-sm" onClick={save} disabled={saving || (!dirty && !creating)}>
                    {saving ? "保存中…" : "保存"}
                  </button>
                </div>
              </div>

              {formError && (
                <div className="border-b border-danger/30 bg-danger/10 px-5 py-2 text-small text-danger">{formError}</div>
              )}

              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto panel-body">
                <div className="grid grid-cols-1 gap-3 md:grid-cols-[160px_minmax(0,1fr)]">
                  <div>
                    <label className="label" htmlFor="ck-kind">
                      类型
                    </label>
                    <select
                      id="ck-kind"
                      className="input"
                      value={form.kind}
                      onChange={(e) => {
                        setForm({ ...form, kind: e.target.value as CraftKind });
                        setDirty(true);
                      }}
                    >
                      {KIND_ORDER.map((k) => (
                        <option key={k} value={k}>
                          {labels.kinds[k] ?? k}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="ck-title">
                      标题（结论式，6–24 字最佳）
                    </label>
                    <input
                      id="ck-title"
                      className="input"
                      value={form.title}
                      onChange={(e) => {
                        setForm({ ...form, title: e.target.value });
                        setDirty(true);
                      }}
                      placeholder="例：第一章必须在 100 字内出现异常"
                    />
                  </div>
                </div>

                <div>
                  <label className="label" htmlFor="ck-summary">
                    摘要（一句话：解决什么问题）
                  </label>
                  <textarea
                    id="ck-summary"
                    className="input"
                    rows={2}
                    value={form.summary}
                    onChange={(e) => {
                      setForm({ ...form, summary: e.target.value });
                      setDirty(true);
                    }}
                    placeholder="读者为什么会觉得这一章好看 / 这条做法能修掉什么毛病"
                  />
                </div>

                <div>
                  <label className="label" htmlFor="ck-body">
                    正文（可执行的做法、步骤、反例、为什么有效）
                  </label>
                  <textarea
                    id="ck-body"
                    className="input font-prose text-body leading-[1.9]"
                    rows={12}
                    value={form.body}
                    onChange={(e) => {
                      setForm({ ...form, body: e.target.value });
                      setDirty(true);
                    }}
                    placeholder="写清楚：什么时候用、怎么做、做到什么程度、常见错误是什么。不要写成散文。"
                  />
                  <div className="mt-1 text-right text-2xs tabular-nums text-faint">{form.body.length} 字</div>
                </div>

                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <div>
                    <label className="label" htmlFor="ck-stage">
                      阶段
                    </label>
                    <select
                      id="ck-stage"
                      className="input"
                      value={form.stage}
                      onChange={(e) => {
                        setForm({ ...form, stage: e.target.value });
                        setDirty(true);
                      }}
                    >
                      {STAGE_ORDER.map((s) => (
                        <option key={s} value={s}>
                          {labels.stages[s] ?? s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="ck-channel">
                      频道
                    </label>
                    <select
                      id="ck-channel"
                      className="input"
                      value={form.channel}
                      onChange={(e) => {
                        setForm({ ...form, channel: e.target.value });
                        setDirty(true);
                      }}
                    >
                      {CHANNELS.map((c) => (
                        <option key={c} value={c}>
                          {c || "不限"}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="ck-genre">
                      题材
                    </label>
                    <input
                      id="ck-genre"
                      className="input"
                      value={form.genre}
                      onChange={(e) => {
                        setForm({ ...form, genre: e.target.value });
                        setDirty(true);
                      }}
                      placeholder="不限"
                    />
                  </div>
                  <div>
                    <label className="label" htmlFor="ck-importance">
                      重要度 <span className="tabular-nums">{form.importance}</span>/5
                    </label>
                    <input
                      id="ck-importance"
                      type="range"
                      min={1}
                      max={5}
                      value={form.importance}
                      onChange={(e) => {
                        setForm({ ...form, importance: Number(e.target.value) });
                        setDirty(true);
                      }}
                      className="w-full accent-primary"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label className="label" htmlFor="ck-tags">
                      标签（逗号分隔）
                    </label>
                    <input
                      id="ck-tags"
                      className="input"
                      value={form.tags}
                      onChange={(e) => {
                        setForm({ ...form, tags: e.target.value });
                        setDirty(true);
                      }}
                      placeholder="开篇，钩子，节奏"
                    />
                  </div>
                  <div className="flex items-end gap-4 pb-1">
                    <label className="flex items-center gap-2 text-small text-muted">
                      <input
                        type="checkbox"
                        checked={form.locked}
                        onChange={(e) => {
                          setForm({ ...form, locked: e.target.checked });
                          setDirty(true);
                        }}
                      />
                      锁定（播种 / 抽取不覆盖）
                    </label>
                    <label className="flex items-center gap-2 text-small text-muted">
                      <input
                        type="checkbox"
                        checked={form.status === "archived"}
                        onChange={(e) => {
                          setForm({ ...form, status: e.target.checked ? "archived" : "active" });
                          setDirty(true);
                        }}
                      />
                      归档（不参与注入）
                    </label>
                  </div>
                </div>
              </div>
            </>
          )}
        </section>

        <aside className="flex h-[calc(100vh-280px)] min-h-[560px] flex-col gap-4 overflow-y-auto">
          <Panel title="注入预览" desc="模拟一次写作会挑到哪些条目" bodyClass="panel-body-tight space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <select className="input" value={previewStage} onChange={(e) => setPreviewStage(e.target.value)}>
                {STAGE_ORDER.filter((s) => s !== "any").map((s) => (
                  <option key={s} value={s}>
                    {labels.stages[s] ?? s}
                  </option>
                ))}
              </select>
              <select
                className="input"
                value={previewGenre}
                onChange={(e) => setPreviewGenre(e.target.value)}
                title="模拟本书题材"
              >
                <option value="">题材不限</option>
                {GENRE_FAMILIES.map((f) => (
                  <option key={f.family} value={f.family}>
                    {f.channel ? `${f.channel} · ` : ""}
                    {f.family}
                  </option>
                ))}
              </select>
            </div>
            <input
              className="input"
              value={previewFocus}
              onChange={(e) => setPreviewFocus(e.target.value)}
              placeholder="焦点，例：主角第一次被当众羞辱，需要章末钩子"
              onKeyDown={(e) => {
                if (e.key === "Enter") void runPreview();
              }}
            />
            <button className="btn-secondary btn-sm w-full" onClick={runPreview} disabled={previewBusy}>
              {previewBusy ? "检索中…" : "查看会注入什么"}
            </button>

            {preview && (
              <div className="space-y-2">
                <p className="text-micro text-muted">
                  命中 <span className="tabular-nums text-ink">{preview.hits.length}</span> 条 ·{" "}
                  <span className="tabular-nums text-ink">{preview.chars}</span> 字
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {preview.hits.map((h) => (
                    <span key={h.id} className="chip" title={h.summary}>
                      {labels.kinds[h.kind] ?? h.kind} · {h.title}
                    </span>
                  ))}
                </div>
                {preview.hits.length === 0 && (
                  <p className="text-2xs leading-relaxed text-faint">
                    没有命中：阶段 / 频道 / 题材过滤后为空，取兜底条目也没有。
                  </p>
                )}
                <p className="text-2xs leading-relaxed text-faint">
                  检索能力：字面 FTS → 同义扩展 →{" "}
                  {preview.semantic
                    ? `向量召回（${preview.semantic.model}${preview.semantic.real ? "" : " · 本地哈希"}）→ `
                    : "向量召回（未配置 NOVEL_EMBED_MODEL）→ "}
                  {preview.rerank ? "模型重排（开）" : "模型重排（关）"}
                </p>
                {preview.block && (
                  <pre className="inset max-h-56 overflow-auto whitespace-pre-wrap p-3 text-2xs leading-relaxed text-muted">
                    {preview.block}
                  </pre>
                )}
              </div>
            )}
          </Panel>

          <Panel title="库容" bodyClass="panel-body-tight space-y-3">
            <div className="grid grid-cols-3 gap-2">
              <Stat label="条目" value={stats?.total ?? 0} />
              <Stat label="锁定" value={stats?.locked ?? 0} />
              <Stat label="归档" value={stats?.archived ?? 0} />
            </div>
            <div className="inset px-3 py-2">
              {KIND_ORDER.map((k) => (
                <MetaRow key={k} label={labels.kinds[k] ?? FALLBACK_KINDS[k] ?? k}>
                  <span className="tabular-nums">{stats?.byKind[k] ?? 0}</span>
                </MetaRow>
              ))}
            </div>
          </Panel>

          <Panel title="更多操作" bodyClass="panel-body-tight space-y-2">
            <button className="btn-secondary btn-sm w-full" onClick={openDeconstruct} disabled={busy !== ""}>
              拆别人的书
            </button>
            <button className="btn-secondary btn-sm w-full" onClick={() => setExtractOpen(true)}>
              从范文提炼知识
            </button>
            <p className="text-2xs leading-relaxed text-faint">
              词条会在写作时自动注入；单个项目的角色 / 地点 / 物品设定请用项目侧栏的「小说知识库」。
            </p>
          </Panel>
        </aside>
      </div>

      {dcOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden">
            <div className="panel-head">
              <div className="min-w-0">
                <h2 className="panel-title">拆别人的书</h2>
                <p className="mt-0.5 text-micro text-faint">只存方法，不存原文</p>
              </div>
              <button className="btn-quiet btn-sm" onClick={() => setDcOpen(false)}>
                关闭
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto panel-body">
              <p className="text-small leading-relaxed text-muted">
                贴一本书的正文（一次最多 24 万字，按章节自动切块），模型逐块提炼「做法 + 证据位置 + 为什么有效 +
                怎么迁移」，入库为拆书案例，可在立项 / 大纲 / 章纲 / 正文时被检索注入。
                <span className="text-ink">原文不入库、不保存</span>
                ；人名地名只用于定位证据，不会成为素材。请只拆你有权使用的文本（公版、已授权、自己的旧稿）。
              </p>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <input
                  className="input"
                  value={dcTitle}
                  onChange={(e) => setDcTitle(e.target.value)}
                  placeholder="参考书名（必填）"
                />
                <select className="input" value={dcChannel} onChange={(e) => setDcChannel(e.target.value)}>
                  <option value="">频道不限</option>
                  <option value="男频">男频</option>
                  <option value="女频">女频</option>
                </select>
                <input
                  className="input"
                  value={dcGenre}
                  onChange={(e) => setDcGenre(e.target.value)}
                  placeholder="题材（如 玄幻，可选）"
                />
              </div>

              <div className="flex flex-wrap items-center gap-3 text-small text-muted">
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={dcSource === "text"} onChange={() => setDcSource("text")} />
                  粘贴 / 读 txt
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={dcSource === "url"} onChange={() => setDcSource("url")} />
                  从链接抓取公开网页
                </label>
                {dcSource === "text" && (
                  <button className="btn-quiet btn-sm" onClick={() => dcFileRef.current?.click()}>
                    批量选 .txt（最多 20 个）
                  </button>
                )}
                <input
                  ref={dcFileRef}
                  type="file"
                  accept="text/plain,.txt,.md"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = e.target.files;
                    if (files && files.length > 1) void enqueueFiles(files);
                    else if (files && files.length === 1) void readTxtFile(files[0]);
                    e.target.value = "";
                  }}
                />
              </div>

              {dcSource === "text" ? (
                <textarea
                  className="input min-h-[240px] font-mono text-small"
                  rows={10}
                  value={dcText}
                  onChange={(e) => setDcText(e.target.value)}
                  placeholder={"粘贴正文（建议按章节保留「第一章 …」这样的小标题，切块更准）\n一次最多 240000 字"}
                />
              ) : (
                <input
                  className="input"
                  value={dcUrl}
                  onChange={(e) => setDcUrl(e.target.value)}
                  placeholder="https://…（公开可访问的页面，例如维基文库 / 古登堡的章节页）"
                />
              )}

              {dcError && (
                <div className="rounded-lg border border-danger/30 bg-danger/10 px-4 py-2.5 text-small text-danger">
                  {dcError}
                </div>
              )}

              {dcQueue.length > 0 && (
                <div className="inset px-3 py-2">
                  <div className="mb-1.5 flex items-center justify-between text-2xs text-faint">
                    <span className="tabular-nums">
                      批量拆书队列（{dcQueue.filter((x) => x.status === "done").length}/{dcQueue.length} 完成）
                    </span>
                    {dcBusy && (
                      <button className="btn-quiet btn-sm" onClick={stopQueue}>
                        停止队列
                      </button>
                    )}
                  </div>
                  <div className="space-y-1">
                    {dcQueue.map((it) => (
                      <div key={it.id} className="flex items-center gap-2 text-micro">
                        <span className="min-w-0 flex-1 truncate text-ink">{it.title}</span>
                        <span className="shrink-0 tabular-nums text-faint">{Math.round(it.chars / 1000)}k 字</span>
                        <span
                          className={`shrink-0 ${
                            it.status === "done"
                              ? "text-ok"
                              : it.status === "failed"
                                ? "text-danger"
                                : it.status === "running"
                                  ? "text-primary"
                                  : "text-muted"
                          }`}
                        >
                          {it.status === "done"
                            ? `完成 +${it.created} / 改 ${it.updated}`
                            : it.status === "failed"
                              ? `失败：${it.error ?? ""}`
                              : it.status === "running"
                                ? "拆书中…"
                                : it.status === "cancelled"
                                  ? "已取消"
                                  : "等待"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {dcJob && (
                <div className="inset px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2 text-small">
                    <span className="text-ink">《{dcJob.title}》</span>
                    <span className="text-muted">
                      {dcJob.status === "running"
                        ? "拆书中"
                        : dcJob.status === "done"
                          ? "已完成"
                          : dcJob.status === "failed"
                            ? "失败"
                            : "已取消"}
                    </span>
                    {dcJob.progress?.total ? (
                      <span className="tabular-nums text-muted">
                        {dcJob.progress.done ?? 0}/{dcJob.progress.total} 块
                      </span>
                    ) : null}
                    {dcJob.status === "running" && (
                      <button className="btn-quiet btn-sm ml-auto" onClick={cancelDeconstruct}>
                        停止
                      </button>
                    )}
                  </div>
                  <div className="mt-1 text-micro leading-relaxed text-muted">{dcJob.progress?.message ?? ""}</div>
                  {dcJob.progress?.current && (
                    <div className="mt-0.5 truncate text-2xs text-faint">{dcJob.progress.current}</div>
                  )}
                  {dcJob.status === "failed" && dcJob.error && (
                    <div className="mt-1 text-micro text-danger">{dcJob.error}</div>
                  )}
                  {dcJob.status === "done" && (
                    <div className="mt-1 text-micro tabular-nums text-muted">
                      新增 {dcJob.result?.created ?? 0} 条 · 更新 {dcJob.result?.updated ?? 0} 条 · 跳过{" "}
                      {dcJob.result?.skipped ?? 0} 条
                    </div>
                  )}
                </div>
              )}

              {dcJobs.length > 0 && (
                <div>
                  <div className="mb-1 text-2xs text-faint">最近拆书</div>
                  <div className="space-y-1">
                    {dcJobs.slice(0, 6).map((j) => (
                      <button
                        key={j.id}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-line px-2.5 py-1.5 text-left text-micro hover:border-primary/40"
                        onClick={() => {
                          setDcJob(j);
                          setDcTitle(j.title);
                        }}
                      >
                        <span className="truncate text-ink">《{j.title}》</span>
                        <span className="shrink-0 text-muted">
                          {j.status === "running"
                            ? "拆书中"
                            : j.status === "done"
                              ? "完成"
                              : j.status === "failed"
                                ? "失败"
                                : "已取消"}
                        </span>
                        <span className="ml-auto shrink-0 tabular-nums text-faint">
                          {new Date(j.createdAt).toLocaleString("zh-CN", { hour12: false })}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
              <span className="mr-auto text-2xs tabular-nums text-faint">
                {dcSource === "text" ? `${dcText.length} / 240000 字` : "只抓单页，不会递归爬站"}
              </span>
              <button className="btn-secondary btn-sm" onClick={() => setDcOpen(false)}>
                取消
              </button>
              <button
                className="btn-primary btn-sm"
                onClick={submitDeconstruct}
                disabled={dcBusy || dcJob?.status === "running"}
              >
                {dcBusy ? "提交中…" : dcJob?.status === "running" ? "拆书中…" : "开始拆书"}
              </button>
            </div>
          </div>
        </div>
      )}

      {importOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden">
            <div className="panel-head">
              <h2 className="panel-title">粘贴导入</h2>
              <button className="btn-quiet btn-sm" onClick={() => setImportOpen(false)}>
                关闭
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto panel-body">
              <div className="flex flex-wrap items-center gap-3 text-small text-muted">
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={importMode === "sections"} onChange={() => setImportMode("sections")} />
                  按 ## 标题拆成多条
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={importMode === "single"} onChange={() => setImportMode("single")} />
                  整段一条
                </label>
                <input
                  className="input w-56"
                  value={importTitle}
                  onChange={(e) => setImportTitle(e.target.value)}
                  placeholder="标题（single 模式用）"
                />
              </div>
              <textarea
                className="input min-h-[260px] font-mono text-small"
                rows={12}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={"## 开篇必须异常\n前 100 字就要出现不对劲的事……\n\n## 章末钩子\n……"}
              />
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
              <span className="mr-auto text-2xs tabular-nums text-faint">{importText.length} 字</span>
              <button className="btn-secondary btn-sm" onClick={() => setImportOpen(false)}>
                取消
              </button>
              <button className="btn-primary btn-sm" onClick={doImport} disabled={busy === "import"}>
                {busy === "import" ? "导入中…" : "导入"}
              </button>
            </div>
          </div>
        </div>
      )}

      {extractOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden">
            <div className="panel-head">
              <h2 className="panel-title">从范文 / 章节提炼知识</h2>
              <button className="btn-quiet btn-sm" onClick={() => setExtractOpen(false)}>
                关闭
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto panel-body">
              <p className="text-small leading-relaxed text-muted">
                粘贴别人的范文、自己的旧章节、或一段拆书笔记，模型会提炼成「可复用的写法」，不会抽这段文本里的人名地名。一次最多
                24000 字。
              </p>
              <input
                className="input"
                value={extractTitle}
                onChange={(e) => setExtractTitle(e.target.value)}
                placeholder="来源标题（可选）"
              />
              <textarea
                className="input min-h-[240px] font-mono text-small"
                rows={10}
                value={extractText}
                onChange={(e) => setExtractText(e.target.value)}
                placeholder="粘贴正文或拆书稿…"
              />
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
              <span className="mr-auto text-2xs tabular-nums text-faint">{extractText.length} / 24000 字</span>
              <button className="btn-secondary btn-sm" onClick={() => setExtractOpen(false)}>
                取消
              </button>
              <button className="btn-primary btn-sm" onClick={doExtract} disabled={busy === "extract"}>
                {busy === "extract" ? "提炼中…" : "开始提炼"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
