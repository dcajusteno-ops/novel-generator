"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { EmptyState, PageHeader, Panel } from "@/components/ui/primitives";
import { waitTask } from "../wait-task";

type KbKind = "character" | "location" | "faction" | "item" | "power" | "term" | "event" | "rule" | "other";
type KbStatus = "canon" | "draft" | "archived";
type RelKind = "ally" | "rival" | "family" | "belongs" | "owns" | "located" | "causes" | "knows" | "other";

interface Entry {
  id: string;
  kind: KbKind;
  name: string;
  aliases: string[];
  summary: string;
  detail: string;
  tags: string[];
  status: KbStatus;
  importance: number;
  locked: boolean;
  firstChapter: number | null;
  source: string;
  sourceRef: string | null;
  updatedAt: number;
  mentionChapters: number;
  mentionTotal: number;
}

interface Relation {
  id: string;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  kind: RelKind;
  note: string;
  direction: "out" | "in";
}

interface Mention {
  chapterIdx: number;
  count: number;
  firstQuote: string;
}

interface Detail {
  entry: Entry;
  relations: Relation[];
  mentions: Mention[];
}

interface Stats {
  total: number;
  byKind: Record<string, number>;
  byStatus: Record<string, number>;
  relations: number;
  mentionedEntries: number;
  mentionedChapters: number;
  conflicts: number;
}

interface Conflict {
  type: "alias_shared" | "alias_vs_name";
  term: string;
  entries: { id: string; name: string; kind: KbKind }[];
}

interface Labels {
  kinds: Record<string, string>;
  statuses: Record<string, string>;
  relations: Record<string, string>;
}

interface KbAutoSettingsView {
  enabled: boolean;
  sync: boolean;
  extract: boolean;
  everyChapters: number;
  autoApprove: boolean;
  lastSyncAt: number;
  lastExtractAt: number;
  lastExtractChapter: number;
}

interface KbAutoStateView {
  settings: KbAutoSettingsView;
  lastWrittenChapter: number;
  extractCursor: number;
  pendingChapters: number;
  nextRange: [number, number] | null;
  due: boolean;
  entries: number;
  drafts: number;
  extracting: boolean;
  blockedReason: string | null;
}

const PAGE_SIZE = 60;

interface ListPayload {
  entries: Entry[];
  total: number;
  stats: Stats;
  conflicts: Conflict[];
  labels: Labels;
}

interface TaskView {
  id: string;
  stage: string;
  status: string;
  progress: { message?: string; done?: number; total?: number; current?: number };
  error?: { message?: string };
}

const KIND_ORDER: KbKind[] = ["character", "location", "faction", "item", "power", "term", "event", "rule", "other"];
const STATUS_ORDER: KbStatus[] = ["canon", "draft", "archived"];
const REL_ORDER: RelKind[] = ["ally", "rival", "family", "belongs", "owns", "located", "causes", "knows", "other"];

const FALLBACK_KINDS: Record<string, string> = {
  character: "人物",
  location: "地点",
  faction: "势力",
  item: "物品",
  power: "力量体系",
  term: "术语",
  event: "事件",
  rule: "规则",
  other: "其他",
};

const SOURCE_LABEL: Record<string, string> = {
  manual: "手动",
  outline: "大纲",
  chapter: "正文抽取",
  sync: "设定同步",
  import: "导入",
};

const EMPTY_FORM = {
  kind: "character" as KbKind,
  name: "",
  aliases: "",
  summary: "",
  detail: "",
  tags: "",
  status: "canon" as KbStatus,
  importance: 3,
  locked: false,
  firstChapter: "",
};

type FormState = typeof EMPTY_FORM;

function toForm(e: Entry): FormState {
  return {
    kind: e.kind,
    name: e.name,
    aliases: e.aliases.join("，"),
    summary: e.summary,
    detail: e.detail,
    tags: e.tags.join("，"),
    status: e.status,
    importance: e.importance,
    locked: e.locked,
    firstChapter: e.firstChapter == null ? "" : String(e.firstChapter),
  };
}

function splitList(s: string): string[] {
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

export default function KnowledgePage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [data, setData] = useState<ListPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [q, setQ] = useState("");
  const [kind, setKind] = useState<KbKind | "all">("all");
  const [status, setStatus] = useState<KbStatus | "all">("all");
  const [pageNo, setPageNo] = useState(0);
  const [total, setTotal] = useState(0);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [relTarget, setRelTarget] = useState("");
  const [relKind, setRelKind] = useState<RelKind>("ally");
  const [relNote, setRelNote] = useState("");
  const [relBusy, setRelBusy] = useState(false);

  const [busyAction, setBusyAction] = useState<"sync" | "scan" | "extract" | null>(null);
  const [progress, setProgress] = useState("");
  const [auto, setAuto] = useState<KbAutoStateView | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const following = useRef(false);

  const labels = data?.labels ?? {
    kinds: FALLBACK_KINDS,
    statuses: { canon: "正史", draft: "草稿", archived: "已归档" },
    relations: { ally: "盟友", rival: "敌对", family: "亲属", belongs: "属于", owns: "拥有", located: "位于", causes: "导致", knows: "知晓", other: "其他" },
  };

  const load = useCallback(
    async (opts: { q?: string; kind?: KbKind | "all"; status?: KbStatus | "all"; page?: number } = {}) => {
      const page = Math.max(0, opts.page ?? 0);
      const search = new URLSearchParams();
      if (opts.q) search.set("q", opts.q);
      if (opts.kind && opts.kind !== "all") search.set("kind", opts.kind);
      if (opts.status && opts.status !== "all") search.set("status", opts.status);
      search.set("limit", String(PAGE_SIZE));
      if (page > 0) search.set("offset", String(page * PAGE_SIZE));
      const res = await fetch(`/api/projects/${id}/knowledge?${search.toString()}`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: ListPayload; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "读取知识库失败");
      setData(json.data);
      setTotal(json.data.total ?? json.data.entries.length);
      setPageNo(page);
      return json.data;
    },
    [id],
  );

  const loadAuto = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/knowledge/auto`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: KbAutoStateView; error?: { message: string } };
    if (json.ok && json.data) setAuto(json.data);
  }, [id]);

  const goPage = useCallback(
    (page: number) => {
      void load({ q, kind, status, page }).catch((err: Error) => setError(err.message));
    },
    [load, q, kind, status],
  );

  const confirmDrafts = useCallback(async () => {
    setBulkBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/bulk`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm" }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { confirmed: number }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "确认失败");
      const n = json.data?.confirmed ?? 0;
      void loadAuto();
      setNotice(n > 0 ? `已确认 ${n} 条草稿，现在可以当设定用了` : "没有待确认的草稿");
      await load({ q, kind, status, page: pageNo });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBulkBusy(false);
    }
  }, [id, load, q, kind, status, pageNo]);

  const loadDetail = useCallback(
    async (entryId: string) => {
      setDetailLoading(true);
      try {
        const res = await fetch(`/api/projects/${id}/knowledge/${entryId}`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: Detail; error?: { message: string } };
        if (!json.ok || !json.data) throw new Error(json.error?.message ?? "读取词条失败");
        setDetail(json.data);
        setForm(toForm(json.data.entry));
        setDirty(false);
        setCreating(false);
        setRelTarget("");
        setFormError(null);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setDetailLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const payload = await load();
        if (!alive) return;
        setSelected((prev) => prev ?? payload.entries[0]?.id ?? null);
      } catch (e) {
        if (alive) setError((e as Error).message);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [load]);

  // 自动维护状态（开关、待抽取章数、上次同步/抽取时间）：进页面就带出来
  useEffect(() => {
    void loadAuto().catch(() => {
      /* 状态读取失败不影响页面其它部分 */
    });
  }, [loadAuto]);

  useEffect(() => {
    if (selected) void loadDetail(selected);
    else {
      setDetail(null);
      setForm(EMPTY_FORM);
      setDirty(false);
    }
  }, [selected, loadDetail]);

  // 进页面时如果后台正在抽取，直接接上进度
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: { active: TaskView[]; recent: TaskView[] } };
        if (!alive || !json.ok || !json.data) return;
        const task = [...json.data.active, ...json.data.recent].find(
          (t) => t.stage === "knowledge.extract" && (t.status === "running" || t.status === "queued"),
        );
        if (task) void followExtract(task.id);
      } catch {
        /* 后台任务状态读取失败不影响页面 */
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  async function followExtract(taskId: string) {
    if (following.current) return;
    following.current = true;
    setBusyAction("extract");
    setProgress("已提交知识库抽取…");
    try {
      const final = await waitTask<TaskView>(id, taskId, (t) => {
        const p = t.progress;
        if (p.message) {
          setProgress(p.done !== undefined && p.total ? `${p.message}（${p.done}/${p.total}）` : p.message);
        }
      });
      if (final.status === "failed") throw new Error(final.error?.message ?? "抽取失败");
      await load({ q, kind, status });
      await refreshDetail();
      void loadAuto();
      setNotice(final.progress.message || "知识库抽取完成");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      following.current = false;
      setBusyAction(null);
      setProgress("");
    }
  }

  async function refreshDetail() {
    if (!selected) return;
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/${selected}`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: Detail };
      if (json.ok && json.data) setDetail(json.data);
    } catch {
      /* 忽略 */
    }
  }

  async function runMaintenance(action: "sync" | "scan") {
    setError(null);
    setNotice(null);
    setBusyAction(action);
    setProgress(action === "sync" ? "正在从人物/设定/事实同步词条…" : "正在扫描正文中出现的词条…");
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          result?: {
            created?: number;
            updated?: number;
            skipped?: number;
            chapters?: number;
            mentions?: number;
            updatedFirstChapter?: number;
          };
        };
        error?: { message: string };
      };
      if (!json.ok || !json.data?.result) throw new Error(json.error?.message ?? "操作失败");
      const r = json.data.result;
      const msg =
        action === "sync"
          ? `同步完成：新增 ${r.created ?? 0} 条，更新 ${r.updated ?? 0} 条，跳过 ${r.skipped ?? 0} 条`
          : `扫描完成：${r.chapters ?? 0} 章，${r.mentions ?? 0} 处引用，补全首次出现章节 ${r.updatedFirstChapter ?? 0} 条`;
      await load({ q, kind, status });
      await refreshDetail();
      void loadAuto();
      setNotice(msg);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyAction(null);
      setProgress("");
    }
  }

  async function startExtract() {
    const ok = await dialogConfirm(
      "从正文抽取知识库？\n\n只会读取已写正文（每批 3 章调一次模型），产出人物/地点/势力/物品/规则等词条；\n不改正文，已有词条只补空字段、不覆盖你手写的内容。",
    );
    if (!ok) return;
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/extract`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "启动失败");
      await followExtract(json.data.taskId);
    } catch (e) {
      setError((e as Error).message);
      setBusyAction(null);
      setProgress("");
    }
  }

  async function patchAuto(
    patch: Partial<Pick<KbAutoSettingsView, "enabled" | "sync" | "extract" | "everyChapters" | "autoApprove">>,
  ) {
    setAutoBusy(true);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/auto`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      const json = (await res.json()) as { ok: boolean; data?: KbAutoStateView; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "保存失败");
      setAuto(json.data);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setAutoBusy(false);
    }
  }

  async function runAutoNow() {
    setAutoBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/auto`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: {
          sync?: { created?: number; updated?: number } | null;
          extract?: { started: boolean; reason: string; taskId?: string; range?: [number, number] };
          state?: KbAutoStateView;
        };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "维护失败");
      if (json.data.state) setAuto(json.data.state);
      const ex = json.data.extract;
      if (ex?.started && ex.taskId) {
        await load({ q, kind, status });
        await followExtract(ex.taskId);
        await loadAuto();
        return;
      }
      const sync = json.data.sync;
      const parts: string[] = [];
      if (sync) parts.push(`同步：新增 ${sync.created ?? 0} 条 / 更新 ${sync.updated ?? 0} 条`);
      if (ex?.reason) parts.push(ex.reason);
      setNotice(parts.filter(Boolean).join("；") || "维护完成");
      await load({ q, kind, status });
      await loadAuto();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setAutoBusy(false);
    }
  }

  function startCreate() {
    setCreating(true);
    setSelected(null);
    setDetail(null);
    setForm(EMPTY_FORM);
    setDirty(false);
    setFormError(null);
  }

  function patchForm<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
    setDirty(true);
  }

  async function save() {
    setFormError(null);
    if (!form.name.trim()) {
      setFormError("词条名不能为空");
      return;
    }
    setSaving(true);
    try {
      const body = {
        kind: form.kind,
        name: form.name.trim(),
        aliases: splitList(form.aliases),
        summary: form.summary,
        detail: form.detail,
        tags: splitList(form.tags),
        status: form.status,
        importance: form.importance,
        locked: form.locked,
        firstChapter: form.firstChapter.trim() ? Number(form.firstChapter) : null,
      };
      if (creating) {
        const res = await fetch(`/api/projects/${id}/knowledge`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { entry?: Entry; warnings?: string[] };
          error?: { message: string };
        };
        if (!json.ok || !json.data?.entry) throw new Error(json.error?.message ?? "创建失败");
        const entry = json.data.entry;
        setCreating(false);
        setNotice(
          json.data.warnings?.length ? `已创建「${entry.name}」，注意：${json.data.warnings.join("；")}` : `已创建「${entry.name}」`,
        );
        await load({ q, kind, status });
        setSelected(entry.id);
      } else if (selected) {
        const res = await fetch(`/api/projects/${id}/knowledge/${selected}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { entry?: Entry; warnings?: string[] };
          error?: { message: string };
        };
        if (!json.ok || !json.data?.entry) throw new Error(json.error?.message ?? "保存失败");
        setDetail((d) => (d ? { ...d, entry: json.data!.entry as Entry } : d));
        setForm(toForm(json.data.entry));
        setDirty(false);
        setNotice(json.data.warnings?.length ? `已保存；注意：${json.data.warnings.join("；")}` : "已保存");
        await load({ q, kind, status });
      }
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!selected) return;
    const name = detail?.entry.name ?? "该词条";
    if (!(await dialogConfirm(`删除「${name}」？\n\n相关的关系与章节引用会一起删除，正文不受影响。`))) return;
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/${selected}`, { method: "DELETE" });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "删除失败");
      setSelected(null);
      setNotice(`已删除「${name}」`);
      await load({ q, kind, status });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function addRelation() {
    if (!selected || !relTarget) return;
    setRelBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/relations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fromId: selected, toId: relTarget, kind: relKind, note: relNote }),
      });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "添加关系失败");
      setRelNote("");
      await refreshDetail();
      await load({ q, kind, status });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRelBusy(false);
    }
  }

  async function removeRelation(relationId: string) {
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/relations?relationId=${encodeURIComponent(relationId)}`, {
        method: "DELETE",
      });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "删除关系失败");
      await refreshDetail();
      await load({ q, kind, status });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function exportKb() {
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/knowledge/export`);
      const json = (await res.json()) as {
        ok: boolean;
        data?: { filename?: string; bundle?: unknown };
        error?: { message: string };
      };
      if (!json.ok || !json.data?.bundle) throw new Error(json.error?.message ?? "导出失败");
      const blob = new Blob([JSON.stringify(json.data.bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = json.data.filename ?? "知识库.json";
      a.click();
      URL.revokeObjectURL(url);
      setNotice("已导出知识库 JSON");
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function onImportFile(file: File) {
    setError(null);
    setNotice(null);
    try {
      const text = await file.text();
      const bundle = JSON.parse(text) as unknown;
      const res = await fetch(`/api/projects/${id}/knowledge/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bundle }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { created?: number; updated?: number; relations?: number; errors?: string[] };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "导入失败");
      setNotice(
        `导入完成：新增 ${json.data.created ?? 0} 条，更新 ${json.data.updated ?? 0} 条，关系 ${json.data.relations ?? 0} 条${
          json.data.errors?.length ? `；${json.data.errors[0]}` : ""
        }`,
      );
      await load({ q, kind, status });
      await refreshDetail();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const entries = data?.entries ?? [];
  const stats = data?.stats;
  const conflicts = data?.conflicts ?? [];
  const totalMentioned = useMemo(() => entries.filter((e) => e.mentionChapters > 0).length, [entries]);

  const catRow = (active: boolean) =>
    `relative flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-small transition-colors ${
      active ? "bg-primary/10 text-ink" : "text-muted hover:bg-elevated/70 hover:text-ink"
    }`;

  const pickKind = (next: KbKind | "all") => {
    setKind(next);
    void load({ q, kind: next, status }).catch((err: Error) => setError(err.message));
  };

  return (
    <>
      <PageHeader
        title="小说知识库"
        desc="人物、地点、势力、物品、力量体系与规则的单一事实来源。写作时【知识库】段会自动带进上下文，抽取与同步都不改正文。"
        actions={
          <>
            <button
              className="btn-secondary btn-sm"
              onClick={() => void runMaintenance("sync")}
              disabled={busyAction !== null}
            >
              {busyAction === "sync" ? "同步中…" : "同步既有设定"}
            </button>
            <button
              className="btn-secondary btn-sm"
              onClick={() => void runMaintenance("scan")}
              disabled={busyAction !== null}
            >
              {busyAction === "scan" ? "扫描中…" : "扫正文引用"}
            </button>
            <button className="btn-secondary btn-sm" onClick={() => void exportKb()}>
              导出
            </button>
            <button className="btn-secondary btn-sm" onClick={() => fileRef.current?.click()}>
              导入
            </button>
            <button className="btn-primary btn-sm" onClick={() => void startExtract()} disabled={busyAction !== null}>
              {busyAction === "extract" ? "抽取中…" : "从正文抽取"}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onImportFile(f);
              }}
            />
          </>
        }
      />

      {(progress || error || notice) && (
        <div className="space-y-2">
          {progress && (
            <div className="rounded-lg border border-primary/30 bg-primary/10 px-4 py-2.5 text-small text-primary">
              {progress}
            </div>
          )}
          {error && (
            <div className="rounded-lg border border-danger/30 bg-danger/10 px-4 py-2.5 text-small text-danger">{error}</div>
          )}
          {notice && (
            <div className="rounded-lg border border-ok/30 bg-ok/10 px-4 py-2.5 text-small text-ok">{notice}</div>
          )}
        </div>
      )}

      {conflicts.length > 0 && (
        <div className="mt-3 rounded-lg border border-warn/30 bg-warn/10 px-4 py-2.5 text-small text-warn">
          发现 {conflicts.length} 处称呼冲突：
          {conflicts.slice(0, 6).map((c, i) => (
            <button
              key={`${c.type}-${c.term}-${i}`}
              className="ml-1.5 underline decoration-warn/40 underline-offset-2 hover:text-ink"
              onClick={() => setSelected(c.entries[0]?.id ?? null)}
              title={c.entries.map((e) => `${e.name}（${labels.kinds[e.kind] ?? e.kind}）`).join(" / ")}
            >
              「{c.term}」{c.type === "alias_shared" ? "被多条共用" : "与另一条同名"}
            </button>
          ))}
          {conflicts.length > 6 ? ` 等 ${conflicts.length} 处` : ""}
        </div>
      )}

      {stats && (
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-micro text-faint">
          <span>
            词条 <span className="font-medium tabular-nums text-ink">{stats.total}</span>
          </span>
          <span>
            关系 <span className="font-medium tabular-nums text-ink">{stats.relations}</span>
          </span>
          <span>
            有引用 <span className="font-medium tabular-nums text-ink">{stats.mentionedEntries}</span> 条 · 覆盖{" "}
            <span className="font-medium tabular-nums text-ink">{stats.mentionedChapters}</span> 章
          </span>
          {totalMentioned > 0 && <span>当前筛选内 {totalMentioned} 条有正文引用</span>}
        </div>
      )}

      {auto && (
        <Panel
          title="自动维护"
          desc="不用记着点按钮：每写完一章自动同步人物/设定/事实，每写满 N 章自动从正文抽取新词条，引用统计随章节落库实时刷新。"
          className="mt-4"
          actions={
            <div className="flex items-center gap-2">
              {auto.extracting && <span className="text-micro text-primary">正在抽取…</span>}
              <button
                className="btn-secondary btn-sm"
                onClick={() => void runAutoNow()}
                disabled={autoBusy || auto.extracting || !auto.settings.enabled}
              >
                {autoBusy ? "维护中…" : "立即维护一次"}
              </button>
            </div>
          }
        >
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <label className={`flex items-center gap-2 text-small ${auto.settings.enabled ? "text-ink" : "text-faint"}`}>
              <input
                type="checkbox"
                checked={auto.settings.enabled}
                disabled={autoBusy}
                onChange={(e) => void patchAuto({ enabled: e.target.checked })}
              />
              自动维护
            </label>
            <label className={`flex items-center gap-2 text-small ${auto.settings.enabled ? "text-muted" : "text-faint"}`}>
              <input
                type="checkbox"
                checked={auto.settings.sync}
                disabled={autoBusy || !auto.settings.enabled}
                onChange={(e) => void patchAuto({ sync: e.target.checked })}
              />
              每章同步既有设定
            </label>
            <label className={`flex items-center gap-2 text-small ${auto.settings.enabled ? "text-muted" : "text-faint"}`}>
              <input
                type="checkbox"
                checked={auto.settings.extract}
                disabled={autoBusy || !auto.settings.enabled}
                onChange={(e) => void patchAuto({ extract: e.target.checked })}
              />
              自动抽取新词条
            </label>
            <label className="flex items-center gap-2 text-micro text-muted">
              每
              <input
                type="number"
                className="input w-16 px-2 py-1 text-center tabular-nums"
                min={1}
                max={100}
                value={auto.settings.everyChapters}
                disabled={autoBusy || !auto.settings.enabled || !auto.settings.extract}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 1 && n <= 100) void patchAuto({ everyChapters: n });
                }}
              />
              章抽一次
            </label>
            <label className={`flex items-center gap-2 text-small ${auto.settings.enabled ? "text-muted" : "text-faint"}`}>
              <input
                type="checkbox"
                checked={auto.settings.autoApprove}
                disabled={autoBusy || !auto.settings.enabled || !auto.settings.extract}
                onChange={(e) => void patchAuto({ autoApprove: e.target.checked })}
              />
              抽到直接转正史
            </label>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-micro text-faint">
            <span>
              已写 <span className="font-medium tabular-nums text-ink">{auto.lastWrittenChapter}</span> 章
            </span>
            <span>
              自动抽取到第 <span className="font-medium tabular-nums text-ink">{Math.max(auto.extractCursor, 0)}</span> 章
            </span>
            <span>
              待抽 <span className="font-medium tabular-nums text-ink">{auto.pendingChapters}</span> 章
              {auto.nextRange ? `（下次 ${auto.nextRange[0]}-${auto.nextRange[1]}）` : ""}
            </span>
            <span>
              词条 <span className="font-medium tabular-nums text-ink">{auto.entries}</span> · 草稿{" "}
              <span className="font-medium tabular-nums text-ink">{auto.drafts}</span>
            </span>
            <span>上次同步 {auto.settings.lastSyncAt ? new Date(auto.settings.lastSyncAt).toLocaleString("zh-CN") : "—"}</span>
            <span>上次抽取 {auto.settings.lastExtractAt ? new Date(auto.settings.lastExtractAt).toLocaleString("zh-CN") : "—"}</span>
            {auto.blockedReason && <span>· {auto.blockedReason}</span>}
          </div>
        </Panel>
      )}

      <div className="mt-4 grid gap-4 xl:grid-cols-[200px_minmax(0,1fr)_360px]">
        {/* ---------- 分类 ---------- */}
        <Panel
          title="分类"
          actions={<span className="text-micro tabular-nums text-faint">{stats?.total ?? 0} 条</span>}
          className="flex h-[calc(100vh-268px)] min-h-[560px] flex-col overflow-hidden"
          bodyClass="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
        >
          <div className="border-b border-line p-3">
            <label className="label" htmlFor="kb-status-filter">
              状态
            </label>
            <select
              id="kb-status-filter"
              className="input"
              value={status}
              onChange={(e) => {
                const v = e.target.value as KbStatus | "all";
                setStatus(v);
                void load({ q, kind, status: v }).catch((err: Error) => setError(err.message));
              }}
            >
              <option value="all">全部状态</option>
              {STATUS_ORDER.map((s) => (
                <option key={s} value={s}>
                  {labels.statuses[s] ?? s}
                </option>
              ))}
            </select>
          </div>

          <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
            <button className={catRow(kind === "all")} onClick={() => pickKind("all")}>
              {kind === "all" && (
                <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate">全部</span>
              <span className="shrink-0 text-micro tabular-nums text-faint">{stats?.total ?? 0}</span>
            </button>
            {KIND_ORDER.map((k) => (
              <button key={k} className={catRow(kind === k)} onClick={() => pickKind(k)}>
                {kind === k && (
                  <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{labels.kinds[k] ?? k}</span>
                <span className="shrink-0 text-micro tabular-nums text-faint">{stats?.byKind[k] ?? 0}</span>
              </button>
            ))}
          </nav>

          {(stats?.byStatus?.draft ?? 0) > 0 && (
            <div className="border-t border-line p-3">
              <button
                className="btn-secondary btn-sm w-full"
                disabled={bulkBusy}
                onClick={() => void confirmDrafts()}
                title="把模型抽取出来的草稿一次转成正史设定"
              >
                {bulkBusy ? "确认中…" : `确认草稿 ${stats?.byStatus?.draft ?? 0}`}
              </button>
            </div>
          )}
        </Panel>

        {/* ---------- 词条列表 ---------- */}
        <Panel
          title="词条"
          actions={<span className="text-micro tabular-nums text-faint">共 {total} 条</span>}
          className="flex h-[calc(100vh-268px)] min-h-[560px] flex-col overflow-hidden"
          bodyClass="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
        >
          <div className="border-b border-line p-3">
            <div className="flex items-center gap-2">
              <input
                className="input"
                placeholder="搜名字 / 别名 / 设定…"
                aria-label="搜索词条"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void load({ q, kind, status }).catch((err: Error) => setError(err.message));
                }}
              />
              <button
                className="btn-secondary btn-sm shrink-0"
                onClick={() => {
                  void load({ q, kind, status }).catch((err: Error) => setError(err.message));
                }}
              >
                搜索
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading ? (
              <div className="space-y-2 p-3">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-16 animate-pulse rounded-lg bg-elevated" />
                ))}
              </div>
            ) : entries.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  title="还没有词条"
                  desc="先同步既有设定，或直接新建一条。"
                  action={
                    <button
                      className="btn-secondary btn-sm"
                      onClick={() => void runMaintenance("sync")}
                      disabled={busyAction !== null}
                    >
                      同步既有设定
                    </button>
                  }
                />
              </div>
            ) : (
              entries.map((e) => (
                <button
                  key={e.id}
                  onClick={() => {
                    setSelected(e.id);
                    setCreating(false);
                  }}
                  className={`relative block w-full border-b border-line/60 px-4 py-3 text-left transition-colors ${
                    selected === e.id ? "bg-primary/10" : "hover:bg-elevated/50"
                  }`}
                >
                  {selected === e.id && (
                    <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" aria-hidden="true" />
                  )}
                  <div className="flex items-center gap-2">
                    <span className="badge-muted shrink-0">{labels.kinds[e.kind] ?? e.kind}</span>
                    <span className="min-w-0 flex-1 truncate text-small font-medium text-ink">{e.name}</span>
                    {e.locked && <span className="badge-warn shrink-0">锁定</span>}
                    <Stars n={e.importance} />
                  </div>
                  <p className="mt-1 truncate text-micro text-muted">{e.summary || "（暂无一句话说明）"}</p>
                  <div className="mt-1 flex items-center gap-2 text-2xs text-faint">
                    <span>{labels.statuses[e.status] ?? e.status}</span>
                    <span aria-hidden="true">·</span>
                    <span>{SOURCE_LABEL[e.source] ?? e.source}</span>
                    {e.mentionChapters > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">{e.mentionChapters} 章出现</span>
                      </>
                    )}
                  </div>
                </button>
              ))
            )}
          </div>

          {total > PAGE_SIZE && (
            <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2">
              <button className="btn-quiet btn-sm" disabled={pageNo === 0} onClick={() => goPage(pageNo - 1)}>
                上一页
              </button>
              <span className="text-2xs tabular-nums text-faint">
                {pageNo * PAGE_SIZE + 1}–{Math.min(total, (pageNo + 1) * PAGE_SIZE)} / 共 {total}
              </span>
              <button
                className="btn-quiet btn-sm"
                disabled={(pageNo + 1) * PAGE_SIZE >= total}
                onClick={() => goPage(pageNo + 1)}
              >
                下一页
              </button>
            </div>
          )}
        </Panel>

        {/* ---------- 详情 ---------- */}
        <section className="panel flex h-[calc(100vh-268px)] min-h-[560px] flex-col overflow-hidden">
          {detailLoading ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-small text-faint">
              <span className="dot animate-pulse bg-primary" aria-hidden="true" />
              读取词条…
            </div>
          ) : creating ? (
            <>
              <div className="panel-head">
                <h2 className="panel-title">新建词条</h2>
                <span className="text-micro text-faint">保存后写入知识库</span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto panel-body">
                <EntryForm
                  title=""
                  form={form}
                  labels={labels}
                  dirty={dirty}
                  saving={saving}
                  error={formError}
                  onChange={patchForm}
                  onSave={() => void save()}
                  onCancel={() => {
                    setCreating(false);
                    setSelected(null);
                  }}
                />
              </div>
            </>
          ) : !selected || !detail ? (
            <div className="flex flex-1 flex-col justify-center p-5">
              <EmptyState
                title="选一个词条"
                desc="左侧选一个词条查看与编辑；也可以直接新建一条。"
                action={
                  <button className="btn-primary btn-sm" onClick={startCreate}>
                    新建词条
                  </button>
                }
              />
            </div>
          ) : (
            <>
              <div className="panel-head">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="badge-muted">{labels.kinds[detail.entry.kind] ?? detail.entry.kind}</span>
                    <span
                      className={
                        detail.entry.status === "canon"
                          ? "badge-ok"
                          : detail.entry.status === "draft"
                            ? "badge-warn"
                            : "badge-muted"
                      }
                    >
                      {labels.statuses[detail.entry.status] ?? detail.entry.status}
                    </span>
                    {detail.entry.locked && <span className="badge-warn">已锁定</span>}
                  </div>
                  <h2 className="panel-title mt-1.5 truncate" title={detail.entry.name}>
                    {detail.entry.name}
                  </h2>
                </div>
                <button
                  className="btn-quiet btn-sm shrink-0 text-danger hover:bg-danger/10"
                  onClick={() => void remove()}
                >
                  删除
                </button>
              </div>

              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto panel-body">
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-micro text-faint">
                  <span>来源 {SOURCE_LABEL[detail.entry.source] ?? detail.entry.source}</span>
                  <span>
                    首次出现 {detail.entry.firstChapter == null ? "未记录" : `第 ${detail.entry.firstChapter} 章`}
                  </span>
                  <span className="tabular-nums">
                    引用 {detail.entry.mentionChapters} 章 / {detail.entry.mentionTotal} 次
                  </span>
                  <span>更新 {new Date(detail.entry.updatedAt).toLocaleString("zh-CN")}</span>
                </div>

                <EntryForm
                  title=""
                  form={form}
                  labels={labels}
                  dirty={dirty}
                  saving={saving}
                  error={formError}
                  onChange={patchForm}
                  onSave={() => void save()}
                  onCancel={() => {
                    setForm(toForm(detail.entry));
                    setDirty(false);
                    setFormError(null);
                  }}
                />

                <div className="inset p-3">
                  <h3 className="mb-2 text-micro font-medium text-ink2">关系（{detail.relations.length}）</h3>
                  <div className="space-y-1">
                    {detail.relations.length === 0 && <p className="text-micro text-faint">还没有关系。</p>}
                    {detail.relations.map((r) => {
                      const dir =
                        r.direction === "out"
                          ? `${labels.relations[r.kind] ?? r.kind} →`
                          : `← ${labels.relations[r.kind] ?? r.kind}`;
                      const other = r.direction === "out" ? r.toName : r.fromName;
                      return (
                        <div key={r.id} className="flex items-center gap-2 text-micro">
                          <span className="shrink-0 text-faint">{dir}</span>
                          <span className="min-w-0 flex-1 truncate text-ink2" title={r.note || undefined}>
                            {other}
                            {r.note ? <span className="text-faint">（{r.note}）</span> : null}
                          </span>
                          <button
                            className="btn-quiet btn-sm shrink-0 text-faint hover:bg-danger/10 hover:text-danger"
                            onClick={() => void removeRelation(r.id)}
                            aria-label={`删除与 ${other} 的关系`}
                          >
                            删除
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-3 space-y-2">
                    <div className="grid grid-cols-2 gap-2">
                      <select
                        className="input"
                        aria-label="关系类型"
                        value={relKind}
                        onChange={(e) => setRelKind(e.target.value as RelKind)}
                      >
                        {REL_ORDER.map((k) => (
                          <option key={k} value={k}>
                            {labels.relations[k] ?? k}
                          </option>
                        ))}
                      </select>
                      <select
                        className="input"
                        aria-label="关系对象"
                        value={relTarget}
                        onChange={(e) => setRelTarget(e.target.value)}
                      >
                        <option value="">选一个词条…</option>
                        {entries
                          .filter((e) => e.id !== detail.entry.id)
                          .map((e) => (
                            <option key={e.id} value={e.id}>
                              {labels.kinds[e.kind] ?? e.kind}：{e.name}
                            </option>
                          ))}
                      </select>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        className="input"
                        placeholder="备注（可选）"
                        aria-label="关系备注"
                        value={relNote}
                        onChange={(e) => setRelNote(e.target.value)}
                      />
                      <button
                        className="btn-secondary btn-sm shrink-0"
                        onClick={() => void addRelation()}
                        disabled={!relTarget || relBusy}
                      >
                        加关系
                      </button>
                    </div>
                  </div>
                </div>

                <div className="inset p-3">
                  <h3 className="mb-2 text-micro font-medium text-ink2">正文引用（{detail.mentions.length} 章）</h3>
                  {detail.mentions.length === 0 ? (
                    <p className="text-micro text-faint">还没在正文里找到这个名字。点上方「扫正文引用」更新。</p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {detail.mentions.map((m) => (
                        <span key={m.chapterIdx} className="chip tabular-nums" title={m.firstQuote}>
                          第 {m.chapterIdx} 章 ×{m.count}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      </div>
    </>
  );
}

function EntryForm(props: {
  title: string;
  form: FormState;
  labels: Labels;
  dirty: boolean;
  saving: boolean;
  error: string | null;
  onChange: <K extends keyof FormState>(key: K, value: FormState[K]) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { title, form, labels, dirty, saving, error, onChange, onSave, onCancel } = props;
  return (
    <div className="space-y-4">
      {title && <h3 className="panel-title">{title}</h3>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">类型</span>
          <select className="input" value={form.kind} onChange={(e) => onChange("kind", e.target.value as KbKind)}>
            {KIND_ORDER.map((k) => (
              <option key={k} value={k}>
                {labels.kinds[k] ?? k}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">名称</span>
          <input className="input" value={form.name} onChange={(e) => onChange("name", e.target.value)} />
        </label>
        <label className="block">
          <span className="label">别名（逗号分隔）</span>
          <input
            className="input"
            value={form.aliases}
            onChange={(e) => onChange("aliases", e.target.value)}
            placeholder="小名、外号、旧称"
          />
        </label>
        <label className="block">
          <span className="label">标签（逗号分隔）</span>
          <input className="input" value={form.tags} onChange={(e) => onChange("tags", e.target.value)} />
        </label>
        <label className="block">
          <span className="label">状态</span>
          <select
            className="input"
            value={form.status}
            onChange={(e) => onChange("status", e.target.value as KbStatus)}
          >
            {STATUS_ORDER.map((s) => (
              <option key={s} value={s}>
                {labels.statuses[s] ?? s}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">重要度</span>
          <select
            className="input"
            value={form.importance}
            onChange={(e) => onChange("importance", Number(e.target.value))}
          >
            {[5, 4, 3, 2, 1].map((n) => (
              <option key={n} value={n}>
                {n} 星
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">首次出现章节</span>
          <input
            className="input"
            value={form.firstChapter}
            onChange={(e) => onChange("firstChapter", e.target.value)}
            placeholder="如 3"
          />
        </label>
        <label className="flex items-center gap-2 self-end pb-2 text-micro text-muted">
          <input type="checkbox" checked={form.locked} onChange={(e) => onChange("locked", e.target.checked)} />
          锁定（抽取 / 同步不覆盖）
        </label>
      </div>
      <label className="block">
        <span className="label">一句话说明（写作时优先带进上下文）</span>
        <input className="input" value={form.summary} onChange={(e) => onChange("summary", e.target.value)} />
      </label>
      <label className="block">
        <span className="label">详细设定</span>
        <textarea
          className="input min-h-[180px] font-prose text-body leading-[1.9]"
          value={form.detail}
          onChange={(e) => onChange("detail", e.target.value)}
          placeholder="身份、能力、限制、代价、归属、位置、已知规则…"
        />
      </label>
      {error && (
        <div className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-small text-danger">{error}</div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn-primary btn-sm" onClick={onSave} disabled={saving}>
          {saving ? "保存中…" : "保存"}
        </button>
        <button className="btn-secondary btn-sm" onClick={onCancel} disabled={saving}>
          {dirty ? "放弃修改" : "取消"}
        </button>
        {dirty && <span className="text-2xs text-warn">有未保存的修改</span>}
      </div>
    </div>
  );
}
