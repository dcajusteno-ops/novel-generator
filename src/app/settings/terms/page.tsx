"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { PageHeader, Panel } from "@/components/ui/primitives";

interface Term {
  id: number;
  source: string;
  target: string;
  tag: string;
  isRegex: boolean;
  enabled: boolean;
  builtin: boolean;
  priority: number;
  scope: "global" | "project";
  overriddenByProject?: boolean;
}

interface ProjectLite {
  id: string;
  title: string;
}

interface Hit {
  source: string;
  target: string;
  tag: string;
  count: number;
}

const SAMPLE =
  "林晚摸出原主那台破华为，屏幕裂了一道。微信上刘桂芳发来一条语音，她没点开，先打开支付宝看余额，又切回京东物流查那个印着「京东物流」的纸箱。窗外一辆白色奥迪停在楼下，对讲机“滴滴”响了两声。";

export default function TermsSettingsPage() {
  const [terms, setTerms] = useState<Term[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<string>("全部");

  const [draft, setDraft] = useState({ source: "", target: "", tag: "", isRegex: false });
  const [editing, setEditing] = useState<{ id: number; source: string; target: string; tag: string; isRegex: boolean } | null>(
    null,
  );

  const [projects, setProjects] = useState<ProjectLite[]>([]);
  const [scopeProject, setScopeProject] = useState<string>("");

  const [previewIn, setPreviewIn] = useState(SAMPLE);
  const [preview, setPreview] = useState<{ output: string; hits: Hit[]; count: number } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  const speak = useCallback((kind: "ok" | "err", text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => setToast(null), 3200);
  }, []);

  const load = useCallback(async (project = scopeProject) => {
    setLoading(true);
    try {
      const qs = project ? `?project=${encodeURIComponent(project)}` : "";
      const res = await fetch(`/api/terms${qs}`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: { terms: Term[] }; error?: { message: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "加载失败");
      setTerms(json.data.terms);
    } catch (e) {
      speak("err", (e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [speak, scopeProject]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/projects", { cache: "no-store" });
        const json = (await res.json()) as { ok: boolean; data?: { items: ProjectLite[] } };
        if (alive && json.ok && json.data) setProjects(json.data.items.map((p) => ({ id: p.id, title: p.title })));
      } catch {
        /* 项目列表加载失败不影响词表编辑 */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const tags = useMemo(() => {
    const s = new Set<string>();
    for (const t of terms) s.add(t.tag);
    return ["全部", ...[...s].sort()];
  }, [terms]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return terms.filter((t) => {
      if (tagFilter !== "全部" && t.tag !== tagFilter) return false;
      if (!q) return true;
      return `${t.source} ${t.target} ${t.tag}`.toLowerCase().includes(q);
    });
  }, [terms, query, tagFilter]);

  async function create() {
    if (!draft.source.trim() || !draft.target.trim()) {
      speak("err", "「原文」和「替换为」都要填");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/terms", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: draft.source,
          target: draft.target,
          tag: draft.tag || "自定义",
          isRegex: draft.isRegex,
          projectId: scopeProject || null,
        }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { terms: Term[] }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "新增失败");
      setDraft({ source: "", target: "", tag: "", isRegex: false });
      await load();
      speak("ok", scopeProject ? "已加入本书词表，下一章生成/清洗立刻生效" : "已加入全局词表，下一章生成/清洗立刻生效");
    } catch (e) {
      speak("err", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function patch(id: number, body: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await fetch(`/api/terms/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { ok: boolean; data?: { terms: Term[] }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "保存失败");
      if (json.data) setTerms(json.data.terms);
      return true;
    } catch (e) {
      speak("err", (e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: number) {
    setBusy(true);
    try {
      const res = await fetch(`/api/terms/${id}`, { method: "DELETE" });
      const json = (await res.json()) as { ok: boolean; data?: { terms: Term[] }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "删除失败");
      if (json.data) setTerms(json.data.terms);
      speak("ok", "已删除");
    } catch (e) {
      speak("err", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function makeOverride(t: Term) {
    if (!scopeProject) return;
    setBusy(true);
    try {
      const res = await fetch("/api/terms/override", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ globalId: t.id, projectId: scopeProject }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { term: Term; terms: Term[] };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "覆盖失败");
      setTerms(json.data.terms);
      const created = json.data.term;
      setEditing({
        id: created.id,
        source: created.source,
        target: created.target,
        tag: created.tag,
        isRegex: created.isRegex,
      });
      speak("ok", "已为本书建一条覆盖，改好「替换为」再点保存");
    } catch (e) {
      speak("err", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function reset(mode: "builtin" | "all") {
    const hint = scopeProject
      ? "清掉这本书的所有覆盖规则，恢复成跟全局一致？"
      : mode === "builtin"
        ? "把内置规则恢复成默认（你新增的自定义规则保留）？"
        : "清空整张词表，只留内置默认规则？自定义规则会被删掉。";
    if (!window.confirm(hint)) return;
    setBusy(true);
    try {
      const res = await fetch("/api/terms/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode, projectId: scopeProject || null }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { terms: Term[] }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "重置失败");
      if (json.data) setTerms(json.data.terms);
      speak("ok", scopeProject ? "已恢复为全局规则" : "已恢复默认");
    } catch (e) {
      speak("err", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runPreview() {
    setPreviewBusy(true);
    try {
      const res = await fetch("/api/terms/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: previewIn, projectId: scopeProject || null }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { output: string; hits: Hit[]; count: number };
        error?: { message: string };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "试改失败");
      setPreview(json.data);
    } catch (e) {
      speak("err", (e as Error).message);
    } finally {
      setPreviewBusy(false);
    }
  }

  const enabledCount = terms.filter((t) => t.enabled).length;

  return (
    <div>
      <PageHeader
        kicker="设置 · 术语表"
        title="名词替换"
        desc="正文里出现现实品牌会让人出戏。这里维护一张词表：默认全局生效，所有写作链路共用，改完立刻生效；也可以给某一本书单独换叫法。命中情况同时进「质检」的现实专名门禁。"
        actions={
          <>
            <span className="badge-muted">
              {enabledCount} / {terms.length} 条启用
            </span>
            <button className="btn-quiet btn-sm" disabled={busy} onClick={() => void reset("builtin")}>
              恢复内置默认
            </button>
            <button className="btn-quiet btn-sm" disabled={busy} onClick={() => void reset("all")}>
              清空并重置
            </button>
          </>
        }
      />

      {toast && (
        <div
          className={`mb-5 rounded-lg border px-4 py-3 text-small ${
            toast.kind === "ok" ? "border-ok/30 bg-ok/10 text-ok" : "border-danger/30 bg-danger/10 text-danger"
          }`}
        >
          {toast.text}
        </div>
      )}

      <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3">
        <span className="shrink-0 text-micro font-semibold uppercase tracking-[0.14em] text-faint">作用域</span>
        <select
          className="input w-full max-w-[280px]"
          value={scopeProject}
          disabled={busy}
          onChange={(e) => {
            setScopeProject(e.target.value);
            setEditing(null);
          }}
        >
          <option value="">全局（所有作品共用）</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
        <span className="min-w-0 flex-1 text-micro leading-relaxed text-faint">
          {scopeProject
            ? "现在编辑的是这本书的词表：新增规则只对本书生效，给全局规则点「本书改叫法」即可单独换掉，删掉覆盖恢复全局。"
            : "现在编辑的是全局词表：所有作品共用。想只给某一本书换叫法，在上面选中那本书。"}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-5">
          <Panel title="新增一条" desc="默认按字面量匹配；勾上「正则」才按正则解释，替换里可用 $1。">
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr_140px_auto]">
              <input
                className="input"
                placeholder="原文（如：华为，或正则 华为(手机|机)）"
                value={draft.source}
                onChange={(e) => setDraft({ ...draft, source: e.target.value })}
              />
              <input
                className="input"
                placeholder="替换为（如：华威，正则里可用 $1）"
                value={draft.target}
                onChange={(e) => setDraft({ ...draft, target: e.target.value })}
              />
              <input
                className="input"
                placeholder="标签（如：手机品牌）"
                value={draft.tag}
                onChange={(e) => setDraft({ ...draft, tag: e.target.value })}
              />
              <div className="flex items-center gap-2">
                <label className="flex cursor-pointer select-none items-center gap-1.5 text-micro text-muted">
                  <input
                    type="checkbox"
                    checked={draft.isRegex}
                    onChange={(e) => setDraft({ ...draft, isRegex: e.target.checked })}
                  />
                  正则
                </label>
                <button className="btn-primary btn-sm" disabled={busy} onClick={() => void create()}>
                  添加
                </button>
              </div>
            </div>
            <p className="mt-3 text-micro leading-relaxed text-faint">
              顺序按表和优先级从上到下执行，所以具体说法放前面、笼统的放后面。
            </p>
          </Panel>

          <Panel
            title="词表"
            bodyClass="p-0"
            className="min-w-0"
            actions={<span className="text-micro text-faint">{visible.length} 条</span>}
          >
            <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
              <input
                className="input h-8 w-56"
                placeholder="搜索原文 / 代称 / 标签"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="flex flex-wrap items-center gap-1.5">
                {tags.map((t) => (
                  <button
                    key={t}
                    onClick={() => setTagFilter(t)}
                    className={`cursor-pointer rounded-full border px-2.5 py-1 text-micro transition-colors ${
                      tagFilter === t
                        ? "border-primary/60 bg-primary/15 text-ink"
                        : "border-line bg-surface2 text-muted hover:text-ink2"
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>

            {loading ? (
              <p className="px-4 py-6 text-small text-muted">加载中…</p>
            ) : visible.length === 0 ? (
              <p className="px-4 py-6 text-small text-muted">没有匹配的规则。</p>
            ) : (
              <div className="max-h-[600px] overflow-auto">
                <table className="table min-w-[560px] table-fixed">
                  <thead className="sticky top-0 z-10 bg-surface text-micro text-faint">
                    <tr className="border-b border-line">
                      <th className="w-[34%] whitespace-nowrap px-4 py-2.5 text-left font-medium">原文</th>
                      <th className="w-[16%] whitespace-nowrap px-4 py-2.5 text-left font-medium">替换为</th>
                      <th className="w-[14%] whitespace-nowrap px-4 py-2.5 text-left font-medium">标签</th>
                      <th className="w-[8%] whitespace-nowrap px-4 py-2.5 text-left font-medium">启用</th>
                      <th className="w-[28%] whitespace-nowrap px-4 py-2.5 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((t) => {
                      const isEditing = editing?.id === t.id;
                      return (
                        <tr key={t.id} className="border-b border-line/60 align-middle transition-colors hover:bg-elevated/60">
                          <td className="px-4 py-2.5">
                            {isEditing ? (
                              <input
                                className="input h-8"
                                value={editing.source}
                                onChange={(e) => setEditing({ ...editing, source: e.target.value })}
                              />
                            ) : (
                              <span className="font-mono text-micro text-ink2">{t.source}</span>
                            )}
                            {t.builtin && <span className="badge-muted ml-2">内置</span>}
                            {t.isRegex && <span className="badge-muted ml-1">正则</span>}
                            {t.scope === "project" && <span className="badge-primary ml-1">本书覆盖</span>}
                            {t.scope === "global" && scopeProject && t.overriddenByProject && (
                              <span className="ml-1.5 text-2xs text-warn">（本书已换叫法）</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5">
                            {isEditing ? (
                              <input
                                className="input h-8"
                                value={editing.target}
                                onChange={(e) => setEditing({ ...editing, target: e.target.value })}
                              />
                            ) : (
                              <span className="text-micro text-ink2" title={t.target}>{t.target}</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5">
                            {isEditing ? (
                              <input
                                className="input h-8"
                                value={editing.tag}
                                onChange={(e) => setEditing({ ...editing, tag: e.target.value })}
                              />
                            ) : (
                              <span className="inline-flex max-w-full items-center"><span className="truncate text-micro text-muted" title={t.tag}>{t.tag}</span></span>
                            )}
                          </td>
                          <td className="px-4 py-2.5">
                            <input
                              type="checkbox"
                              className="cursor-pointer"
                              checked={t.enabled}
                              disabled={busy}
                              onChange={(e) => void patch(t.id, { enabled: e.target.checked })}
                            />
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            {isEditing ? (
                              <span className="flex items-center justify-end gap-1 whitespace-nowrap">
                                <button
                                  className="btn-primary btn-sm"
                                  disabled={busy}
                                  onClick={async () => {
                                    const okk = await patch(t.id, {
                                      source: editing.source,
                                      target: editing.target,
                                      tag: editing.tag,
                                      isRegex: editing.isRegex,
                                    });
                                    if (okk) setEditing(null);
                                  }}
                                >
                                  保存
                                </button>
                                <button className="btn-quiet btn-sm" onClick={() => setEditing(null)}>
                                  取消
                                </button>
                              </span>
                            ) : (
                              <span className="flex items-center justify-end gap-1 whitespace-nowrap">
                                {t.scope === "global" && scopeProject && (
                                  <button
                                    className="btn-quiet btn-sm text-primary"
                                    disabled={busy || Boolean(t.overriddenByProject)}
                                    title={t.overriddenByProject ? "本书已经覆盖过这条" : "给这本书单独换一个叫法"}
                                    onClick={() => void makeOverride(t)}
                                  >
                                    改叫法
                                  </button>
                                )}
                                <button
                                  className="btn-quiet btn-sm"
                                  onClick={() =>
                                    setEditing({
                                      id: t.id,
                                      source: t.source,
                                      target: t.target,
                                      tag: t.tag,
                                      isRegex: t.isRegex,
                                    })
                                  }
                                >
                                  编辑
                                </button>
                                <button
                                  className="btn-quiet btn-sm text-danger hover:text-danger"
                                  disabled={busy}
                                  onClick={() => void remove(t.id)}
                                >
                                  删除
                                </button>
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        <aside className="space-y-5">
          <Panel
            title="试改一段"
            actions={
              <button className="btn-primary btn-sm" disabled={previewBusy} onClick={() => void runPreview()}>
                {previewBusy ? "试改中…" : "试改"}
              </button>
            }
          >
            <textarea
              className="input min-h-[140px] font-prose text-body leading-[1.9]"
              value={previewIn}
              onChange={(e) => setPreviewIn(e.target.value)}
            />
            <p className="mt-2 text-micro text-faint">用当前词表跑一遍，不会写库。</p>
            {preview && (
              <div className="mt-3 space-y-2">
                <div className="inset p-3 font-prose text-small leading-[1.9] text-ink2">{preview.output}</div>
                <p className="text-micro text-muted">
                  命中 <span className="tabular-nums text-ink">{preview.count}</span> 处
                </p>
                {preview.hits.length > 0 && (
                  <ul className="space-y-1">
                    {preview.hits.map((h) => (
                      <li
                        key={`${h.source}-${h.tag}`}
                        className="flex items-center justify-between gap-2 text-micro text-muted"
                      >
                        <span className="font-mono">{h.source}</span>
                        <span className="truncate">→ {h.target}</span>
                        <span className="shrink-0 tabular-nums">×{h.count}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Panel>

          <Panel title="说明">
            <ul className="space-y-2 text-micro leading-relaxed text-muted">
              <li>默认全局：换一本书、换一个项目都用这张表；在顶部选中某本书可以只改那本书的叫法。</li>
              <li>本书覆盖优先于全局：同一「原文」本书有覆盖时只用本书的；删掉覆盖即回到全局叫法。</li>
              <li>执行顺序按优先级从上到下：先写具体说法（华为手机），再写笼统的（华为）。</li>
              <li>新增的普通词默认按字面量匹配，不用转义；勾「正则」才按正则解释。</li>
              <li>停用（取消勾选）只是不替换，不会删规则；「清空并重置」会删掉自定义规则。</li>
              <li>已经写好的章节不会自动回改，需要重新清洗或重新生成才会用上新词表。</li>
              <li>词表外的专名不会被删，交给「质检」里的现实专名门禁提醒。</li>
            </ul>
          </Panel>
        </aside>
      </div>
    </div>
  );
}
