"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { EmptyState, PageHeader, Panel } from "@/components/ui/primitives";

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
    <>
      <PageHeader
        title="番外"
        desc="独立于主线的短篇。沿用同一世界观和人物声音，不影响主线卷纲、章节与字数统计。"
      />

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-5">
          <Panel title="写一篇番外" desc="写清楚想看的场景或主题，AI 会按主线设定写一篇独立短篇。" className="max-w-3xl">
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
              <div>
                <label className="label" htmlFor="extra-title">
                  标题（可选）
                </label>
                <input
                  id="extra-title"
                  className="input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="留空自动取"
                  disabled={busy}
                />
              </div>
              <div>
                <label className="label" htmlFor="extra-words">
                  篇幅
                </label>
                <select
                  id="extra-words"
                  className="input"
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
              </div>
            </div>
            <div className="mt-3">
              <label className="label" htmlFor="extra-theme">
                想写什么
              </label>
              <textarea
                id="extra-theme"
                className="input"
                rows={3}
                value={theme}
                onChange={(e) => setTheme(e.target.value)}
                placeholder="例如：主角少年时在宗门后山捡到一只受伤的狐狸，写他们相处的一个雨夜。"
                disabled={busy}
              />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button className="btn-primary" onClick={generate} disabled={busy}>
                {busy ? "生成中…" : "生成番外"}
              </button>
              {busy && <span className="text-micro text-faint">可以切页，生成会在后台继续</span>}
            </div>
            {error && (
              <div className="mt-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-small text-danger">
                {error}
              </div>
            )}
            {notice && !error && (
              <div className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-small text-ok">{notice}</div>
            )}
            {busy && liveText && (
              <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface2 p-4 font-prose text-small leading-relaxed text-ink2">
                {liveText}
              </pre>
            )}
          </Panel>

          <Panel
            title="番外列表"
            desc={items.length ? `共 ${items.length} 篇` : undefined}
            bodyClass="p-0"
          >
            {loading ? (
              <div className="space-y-2 p-5">
                {[0, 1].map((i) => (
                  <div key={i} className="h-12 animate-pulse rounded-lg bg-elevated" />
                ))}
              </div>
            ) : items.length === 0 ? (
              <div className="p-5">
                <EmptyState title="还没有番外" desc="在上面写一个主题，生成第一篇。" />
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {items.map((item) => (
                  <li key={item.id}>
                    <div className="flex flex-wrap items-center gap-3 px-5 py-3 transition-colors hover:bg-elevated/40">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-small font-medium text-ink">{item.title}</div>
                        <div className="mt-0.5 truncate text-micro text-faint">{item.theme}</div>
                      </div>
                      <span className="badge-ok tabular-nums">{item.wordCount} 字</span>
                      <span className="shrink-0 text-micro text-faint">{fmtTime(item.createdAt)}</span>
                      <button className="btn-quiet btn-sm" onClick={() => openDetail(item)}>
                        {openId === item.id ? "收起" : "阅读"}
                      </button>
                      <button className="btn-quiet btn-sm text-danger hover:bg-danger/10" onClick={() => remove(item)}>
                        删除
                      </button>
                    </div>
                    {openId === item.id && (
                      <div className="border-t border-line bg-surface2/60 px-5 py-4">
                        {detailLoading && !contents[item.id] ? (
                          <div className="text-small text-faint">读取中…</div>
                        ) : (
                          <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap font-prose text-[15px] leading-[1.95] text-ink">
                            {contents[item.id] ?? ""}
                          </pre>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        <aside className="space-y-5">
          <Panel title="番外怎么用">
            <ul className="space-y-2 text-small text-muted">
              <li>· 用来写人物小传、配角支线、某个雨夜这样的单片场景。</li>
              <li>· 不影响主线章号、卷纲与字数统计，删掉也不会伤到正文。</li>
              <li>· 生成过程和正文一样走后台任务，切页不会中断。</li>
            </ul>
          </Panel>
        </aside>
      </div>
    </>
  );
}
