"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

interface ExtraItem {
  id: string;
  title: string;
  theme: string;
  wordCount: number;
  status: string;
  createdAt: number;
}

interface TaskView {
  id: string;
  stage: string;
  status: string;
  progress: { message?: string; chars?: number; liveText?: string };
  liveText?: string;
  error?: { message?: string };
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ExtrasPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [items, setItems] = useState<ExtraItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState("");
  const [theme, setTheme] = useState("");
  const [words, setWords] = useState(2000);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liveText, setLiveText] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [contents, setContents] = useState<Record<string, string>>({});
  const [detailLoading, setDetailLoading] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/extras`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: { items: ExtraItem[] }; error?: { message: string } };
    if (json.ok && json.data) setItems(json.data.items);
    else setError(json.error?.message ?? "加载失败");
  }, [id]);

  useEffect(() => {
    void load().finally(() => setLoading(false));
  }, [load]);

  async function follow(taskId: string) {
    setBusy(true);
    try {
      for (let i = 0; i < 1200; i++) {
        const res = await fetch(`/api/projects/${id}/tasks`, { cache: "no-store" });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { active: TaskView[]; recent: TaskView[] };
        };
        if (json.ok && json.data) {
          const task = [...json.data.active, ...json.data.recent].find((t) => t.id === taskId);
          if (task) {
            const snap = task.liveText ?? task.progress.liveText ?? "";
            if (snap) setLiveText(snap);
            if (task.status !== "running" && task.status !== "queued") {
              if (task.status === "failed") throw new Error(task.error?.message ?? "生成失败");
              if (task.status === "cancelled") setNotice("已停止生成");
              else setNotice("番外生成完成");
              break;
            }
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setLiveText("");
    }
  }

  async function generate() {
    setError(null);
    setNotice(null);
    if (theme.trim().length < 4) {
      setError("先写清楚这篇番外想写什么（至少 4 个字）");
      return;
    }
    setBusy(true);
    setLiveText("");
    try {
      const res = await fetch(`/api/projects/${id}/extras`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: title.trim() || undefined, theme: theme.trim(), wordCount: words }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { taskId?: string }; error?: { message: string } };
      if (!json.ok || !json.data?.taskId) throw new Error(json.error?.message ?? "提交失败");
      setBusy(false);
      await follow(json.data.taskId);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  async function openDetail(item: ExtraItem) {
    if (openId === item.id) {
      setOpenId(null);
      return;
    }
    setOpenId(item.id);
    if (contents[item.id]) return;
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/projects/${id}/extras/${item.id}`, { cache: "no-store" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { extra: { content: string } };
        error?: { message: string };
      };
      if (json.ok && json.data) {
        const content = json.data.extra.content;
        setContents((prev) => ({ ...prev, [item.id]: content }));
      } else setError(json.error?.message ?? "读取失败");
    } finally {
      setDetailLoading(false);
    }
  }

  async function remove(item: ExtraItem) {
    if (!(await dialogConfirm(`删除番外《${item.title}》？删除后不可恢复。`))) return;
    try {
      const res = await fetch(`/api/projects/${id}/extras/${item.id}`, { method: "DELETE" });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "删除失败");
      if (openId === item.id) setOpenId(null);
      setContents((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <main className="mx-auto max-w-5xl px-6 py-8">
      <div className="mb-5">
        <Link href={`/projects/${id}`} className="text-2xs text-muted hover:text-ink">
          ← 工作台
        </Link>
        <h1 className="mt-2 font-ui text-xl font-semibold">番外</h1>
        <p className="mt-1 text-xs text-muted">
          独立于主线的短篇。沿用同一世界观和人物声音，不影响主线卷纲、章节与字数统计。
        </p>
      </div>

      <div className="mb-4 rounded-lg border border-accent/35 bg-accent/6 px-4 py-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-ink">写一篇番外</div>
            <div className="mt-0.5 text-2xs text-muted">写清楚想看的场景或主题，AI 会按主线设定写一篇独立短篇。</div>
          </div>
          <label className="text-2xs text-muted" htmlFor="extra-title">
            标题（可选）
            <input
              id="extra-title"
              className="input ml-1 inline-block w-40 py-1 text-2xs"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="留空自动取"
              disabled={busy}
            />
          </label>
          <label className="text-2xs text-muted" htmlFor="extra-words">
            篇幅
            <select
              id="extra-words"
              className="input ml-1 inline-block w-24 py-1 text-2xs"
              value={words}
              onChange={(e) => setWords(Number(e.target.value))}
              disabled={busy}
            >
              {[1500, 2000, 3000, 4000].map((n) => (
                <option key={n} value={n}>
                  约 {n} 字
                </option>
              ))}
            </select>
          </label>
        </div>
        <textarea
          className="input mt-2 w-full py-2 text-xs"
          rows={3}
          value={theme}
          onChange={(e) => setTheme(e.target.value)}
          placeholder="例如：主角少年时在宗门后山捡到一只受伤的狐狸，写他们相处的一个雨夜。"
          disabled={busy}
        />
        <div className="mt-2 flex items-center gap-2">
          <button className="btn-primary text-2xs" onClick={generate} disabled={busy}>
            {busy ? "生成中…" : "生成番外"}
          </button>
          {busy && <span className="text-2xs text-muted">可以切页，生成会在后台继续</span>}
        </div>
        {error && (
          <div className="mt-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-2xs text-danger">
            {error}
          </div>
        )}
        {notice && !error && (
          <div className="mt-2 rounded-lg border border-ok/30 bg-ok/10 px-3 py-1.5 text-2xs text-ok">{notice}</div>
        )}
        {busy && liveText && (
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-[#1d1622] p-3 font-prose text-[13px] leading-relaxed text-ink/90">
            {liveText}
          </pre>
        )}
      </div>

      {loading ? (
        <div className="card px-6 py-14 text-center text-sm text-muted">加载中…</div>
      ) : items.length === 0 ? (
        <div className="card px-6 py-14 text-center">
          <p className="text-sm text-muted">还没有番外</p>
          <p className="mt-1 text-2xs text-muted/60">在上面写一个主题，生成第一篇。</p>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((item) => (
            <div key={item.id} className="card px-4 py-3">
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs text-ink">{item.title}</div>
                  <div className="mt-0.5 truncate text-[10px] text-muted/70">{item.theme}</div>
                </div>
                <span className="text-2xs text-ok">{item.wordCount} 字</span>
                <span className="text-2xs text-muted/50">{fmtTime(item.createdAt)}</span>
                <button className="text-2xs text-primary hover:underline" onClick={() => openDetail(item)}>
                  {openId === item.id ? "收起" : "阅读"}
                </button>
                <button className="text-2xs text-danger/80 hover:underline" onClick={() => remove(item)}>
                  删除
                </button>
              </div>
              {openId === item.id && (
                <div className="mt-2 rounded-lg border border-line bg-elevated p-3">
                  {detailLoading && !contents[item.id] ? (
                    <div className="text-2xs text-muted">读取中…</div>
                  ) : (
                    <pre className="max-h-[480px] overflow-auto whitespace-pre-wrap font-prose text-[13px] leading-relaxed text-ink/90">
                      {contents[item.id] ?? ""}
                    </pre>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </main>
  );
}
