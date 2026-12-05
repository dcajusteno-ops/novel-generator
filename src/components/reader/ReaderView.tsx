"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dialogAlert, dialogConfirm } from "@/components/ui/AppDialog.tsx";

interface ChapterMeta {
  chapterIdx: number;
  title: string | null;
  wordCount: number;
  status: string;
  updatedAt: number;
}

interface ChapterDetail {
  chapterIdx: number;
  title: string | null;
  content: string;
  wordCount: number;
  status: string;
  version: number;
  updatedAt: number;
}

type Theme = "night" | "paper" | "sepia" | "green";

interface ReaderSettings {
  fontSize: number;
  lineHeight: number;
  font: "prose" | "ui";
  theme: Theme;
  width: number;
}

const SETTINGS_KEY = "novel-reader-settings:v1";
const progressKey = (id: string) => `novel-reader-progress:v1:${id}`;
const FONT_PROSE = "Songti SC, Noto Serif SC, SimSun, Georgia, serif";
const FONT_UI = "Inter, PingFang SC, Microsoft YaHei, Noto Sans SC, system-ui, sans-serif";

const DEFAULT_SETTINGS: ReaderSettings = { fontSize: 19, lineHeight: 1.95, font: "prose", theme: "night", width: 72 };

const THEMES: Record<
  Theme,
  { bg: string; surface: string; text: string; muted: string; line: string; accent: string; label: string }
> = {
  night: {
    bg: "#100D16",
    surface: "rgba(30,25,44,.88)",
    text: "#E8E3F2",
    muted: "#9C93B4",
    line: "rgba(168,134,232,.20)",
    accent: "#A886E8",
    label: "夜色",
  },
  paper: {
    bg: "#F7F5F1",
    surface: "rgba(255,255,255,.92)",
    text: "#2B2833",
    muted: "#77717F",
    line: "rgba(60,50,80,.12)",
    accent: "#7A5BC0",
    label: "月白",
  },
  sepia: {
    bg: "#EDE2CC",
    surface: "rgba(255,250,238,.9)",
    text: "#3B3226",
    muted: "#7C6F58",
    line: "rgba(90,70,40,.16)",
    accent: "#9A6B2F",
    label: "羊皮纸",
  },
  green: {
    bg: "#16211A",
    surface: "rgba(28,42,33,.9)",
    text: "#D9E6DA",
    muted: "#8FA593",
    line: "rgba(120,170,130,.20)",
    accent: "#7FB08A",
    label: "护眼绿",
  },
};

const STATUS_TEXT: Record<string, string> = {
  needs_review: "待复核",
  generated: "已生成",
  repaired: "已修复",
  draft: "草稿",
  settled: "已结算",
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { cache: "no-store", ...init });
  const json = (await res.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: { message?: string } }
    | null;
  if (!res.ok || !json?.ok) {
    throw new Error(json?.error?.message || `请求失败（HTTP ${res.status}）`);
  }
  return json.data as T;
}

function loadSettings(): ReaderSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null") as Partial<ReaderSettings> | null;
    if (!raw) return DEFAULT_SETTINGS;
    return {
      fontSize: Number(raw.fontSize) || DEFAULT_SETTINGS.fontSize,
      lineHeight: Number(raw.lineHeight) || DEFAULT_SETTINGS.lineHeight,
      font: raw.font === "ui" ? "ui" : "prose",
      theme: raw.theme && raw.theme in THEMES ? (raw.theme as Theme) : DEFAULT_SETTINGS.theme,
      width: Number(raw.width) || DEFAULT_SETTINGS.width,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

interface Progress {
  chapterIdx: number;
  ratio: number;
}

function loadProgress(projectId: string): Progress | null {
  try {
    const raw = JSON.parse(localStorage.getItem(progressKey(projectId)) ?? "null") as Partial<Progress> | null;
    if (!raw || !Number.isInteger(raw.chapterIdx)) return null;
    return { chapterIdx: Number(raw.chapterIdx), ratio: Math.min(1, Math.max(0, Number(raw.ratio) || 0)) };
  } catch {
    return null;
  }
}

function paragraphsOf(content: string): string[] {
  return content
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

export function ReaderView({ projectId, bookTitle }: { projectId: string; bookTitle: string }) {
  const [toc, setToc] = useState<ChapterMeta[]>([]);
  const [tocError, setTocError] = useState<string | null>(null);
  const [idx, setIdx] = useState<number | null>(null);
  const [chapter, setChapter] = useState<ChapterDetail | null>(null);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [retitleBusy, setRetitleBusy] = useState(false);
  const [settings, setSettings] = useState<ReaderSettings>(DEFAULT_SETTINGS);
  const [showSettings, setShowSettings] = useState(false);
  const [showToc, setShowToc] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const progressRef = useRef<Progress | null>(null);
  const pendingRestoreRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const theme = THEMES[settings.theme];

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  // 重构本章标题：模型起名，没配模型就按章纲清洗
  const retitle = useCallback(async () => {
    if (idx == null || retitleBusy) return;
    setRetitleBusy(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/chapters/${idx}/retitle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "auto" }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        error?: { message: string };
        data?: { title: string; usedModel: boolean };
      };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "重构标题失败");
      const title = json.data.title;
      setChapter((prev) => (prev ? { ...prev, title } : prev));
      setToc((prev) => prev.map((c) => (c.chapterIdx === idx ? { ...c, title } : c)));
      showToast(json.data.usedModel ? `标题已改：${title}` : `已按章纲整理：${title}`);
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      setRetitleBusy(false);
    }
  }, [idx, projectId, retitleBusy, showToast]);

  // 目录 + 上次阅读位置
  useEffect(() => {
    let alive = true;
    setSettings(loadSettings());
    progressRef.current = loadProgress(projectId);

    (async () => {
      try {
        const data = await api<{ chapters: ChapterMeta[] }>(`/api/projects/${projectId}/chapters`);
        if (!alive) return;
        const list = data.chapters.filter((c) => c.wordCount > 0);
        setToc(list);
        if (list.length === 0) {
          setTocError("这本书还没有写好的正文，先去写作台写一章吧。");
          return;
        }
        const fromQuery = Number(new URLSearchParams(window.location.search).get("chapter")) || 0;
        const wanted =
          (list.some((c) => c.chapterIdx === fromQuery) && fromQuery) ||
          (progressRef.current && list.some((c) => c.chapterIdx === progressRef.current!.chapterIdx)
            ? progressRef.current.chapterIdx
            : 0) ||
          list[0].chapterIdx;
        setIdx(wanted);
      } catch (e) {
        if (alive) setTocError((e as Error).message);
      }
    })();
    return () => {
      alive = false;
    };
  }, [projectId]);

  // 加载正文
  useEffect(() => {
    if (idx == null) return;
    let alive = true;
    setLoadingChapter(true);
    setEditing(false);
    setChapter(null);
    (async () => {
      try {
        const data = await api<{ chapter: ChapterDetail }>(`/api/projects/${projectId}/reader/${idx}`);
        if (!alive) return;
        setChapter(data.chapter);
        const saved = progressRef.current;
        pendingRestoreRef.current = saved && saved.chapterIdx === idx ? saved.ratio : 0;
      } catch (e) {
        if (alive) showToast((e as Error).message);
      } finally {
        if (alive) setLoadingChapter(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [idx, projectId, showToast]);

  // 章节渲染后恢复滚动位置
  useEffect(() => {
    if (!chapter) return;
    const ratio = pendingRestoreRef.current;
    pendingRestoreRef.current = null;
    window.requestAnimationFrame(() => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      window.scrollTo({ top: ratio && max > 0 ? ratio * max : 0, behavior: "instant" as ScrollBehavior });
    });
  }, [chapter]);

  // 记录阅读进度
  useEffect(() => {
    if (idx == null) return;
    let timer: number | null = null;
    const onScroll = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        const ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
        const saved = { chapterIdx: idx, ratio };
        progressRef.current = saved;
        try {
          localStorage.setItem(progressKey(projectId), JSON.stringify(saved));
        } catch {
          /* 忽略存储失败 */
        }
      }, 240);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (timer) window.clearTimeout(timer);
    };
  }, [idx, projectId]);

  // 地址栏同步章号
  useEffect(() => {
    if (idx == null) return;
    const url = `${window.location.pathname}?chapter=${idx}`;
    window.history.replaceState(null, "", url);
  }, [idx]);

  // 记忆阅读设置
  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      /* 忽略存储失败 */
    }
  }, [settings]);

  const pos = useMemo(() => toc.findIndex((c) => c.chapterIdx === idx), [toc, idx]);
  const prevIdx = pos > 0 ? toc[pos - 1].chapterIdx : null;
  const nextIdx = pos >= 0 && pos < toc.length - 1 ? toc[pos + 1].chapterIdx : null;

  const go = useCallback((target: number | null) => {
    if (target == null) return;
    setShowToc(false);
    setIdx(target);
    window.scrollTo({ top: 0 });
  }, []);

  // 键盘翻页
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
      if (e.key === "Escape") {
        setShowSettings(false);
        setShowToc(false);
        return;
      }
      if (editing) return;
      if (e.key === "ArrowLeft" && prevIdx != null) {
        e.preventDefault();
        go(prevIdx);
      } else if (e.key === "ArrowRight" && nextIdx != null) {
        e.preventDefault();
        go(nextIdx);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, go, prevIdx, nextIdx]);

  const startEdit = () => {
    if (!chapter) return;
    setDraft(chapter.content);
    setEditing(true);
  };

  const cancelEdit = async () => {
    if (draft.trim() !== (chapter?.content ?? "").trim()) {
      const yes = await dialogConfirm({
        title: "放弃修改？",
        message: "这次改动还没保存，离开后会丢失。",
        confirmText: "放弃",
        danger: true,
      });
      if (!yes) return;
    }
    setEditing(false);
  };

  const save = async () => {
    if (idx == null || saving) return;
    const text = draft.trim();
    if (!text) {
      await dialogAlert({ title: "正文为空", message: "先写点什么再保存。" });
      return;
    }
    setSaving(true);
    try {
      const r = await api<{ version: number; wordCount: number; ruleIssues: { type: string; description: string }[] }>(
        `/api/projects/${projectId}/chapters/${idx}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: text }),
        },
      );
      setChapter((prev) =>
        prev
          ? { ...prev, content: text, wordCount: r.wordCount, version: r.version, status: "needs_review" }
          : prev,
      );
      setToc((prev) =>
        prev.map((c) => (c.chapterIdx === idx ? { ...c, wordCount: r.wordCount, status: "needs_review" } : c)),
      );
      setEditing(false);
      showToast(`已保存 · 第 ${r.version} 版 · ${r.wordCount} 字`);
      if (r.ruleIssues?.length) {
        await dialogAlert({
          title: "已保存，但有连续性提醒",
          message: r.ruleIssues.map((i) => `· ${i.description}`).join("；"),
        });
      }
    } catch (e) {
      await dialogAlert({ title: "保存失败", message: (e as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const paragraphs = useMemo(() => (chapter ? paragraphsOf(chapter.content) : []), [chapter]);
  const draftCount = draft.replace(/\s/g, "").length;

  const font = settings.font === "prose" ? FONT_PROSE : FONT_UI;

  return (
    <div className="min-h-dvh" style={{ background: theme.bg, color: theme.text }}>
      {/* 顶栏 */}
      <header
        className="sticky top-0 z-30 backdrop-blur"
        style={{ background: theme.surface, borderBottom: `1px solid ${theme.line}` }}
      >
        <div className="mx-auto flex h-12 max-w-[1280px] items-center gap-1.5 px-3">
          <Link
            href={`/projects/${projectId}`}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[15px] transition-colors"
            style={{ color: theme.muted }}
            title="返回工作台"
          >
            ←
          </Link>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium" style={{ color: theme.text }}>
              {bookTitle}
            </div>
            <div className="truncate text-[11px]" style={{ color: theme.muted }}>
              {idx != null && chapter
                ? `第 ${idx} 章${chapter.title ? ` · ${chapter.title}` : ""} · 第 ${chapter.version} 版 · ${chapter.wordCount} 字`
                : loadingChapter
                  ? "正在载入…"
                  : ""}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowToc(true)}
            className="h-8 shrink-0 rounded-lg px-2.5 text-[12px] transition-colors"
            style={{ color: theme.muted }}
            title="目录"
          >
            目录
          </button>
          <button
            type="button"
            onClick={() => void retitle()}
            disabled={!chapter || loadingChapter || editing || retitleBusy}
            className="h-8 shrink-0 rounded-lg px-2.5 text-[12px] transition-colors disabled:opacity-40"
            style={{ color: theme.muted }}
            title="让模型给这一章起个短标题（没配模型时按章纲自动整理）"
          >
            {retitleBusy ? "改名中…" : "改题"}
          </button>
          {editing ? (
            <>
              <button
                type="button"
                onClick={cancelEdit}
                className="h-8 shrink-0 rounded-lg px-2.5 text-[12px] transition-colors"
                style={{ color: theme.muted }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={save}
                disabled={saving}
                className="h-8 shrink-0 rounded-lg px-3 text-[12px] font-medium transition-opacity disabled:opacity-50"
                style={{ background: theme.accent, color: "#17121F" }}
              >
                {saving ? "保存中…" : "保存"}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={startEdit}
              disabled={!chapter || loadingChapter}
              className="h-8 shrink-0 rounded-lg px-2.5 text-[12px] transition-colors disabled:opacity-40"
              style={{ color: theme.muted }}
              title="编辑这一章"
            >
              编辑
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className="h-8 shrink-0 rounded-lg px-2.5 text-[12px] transition-colors"
            style={{ color: theme.muted }}
            title="阅读设置"
          >
            Aa
          </button>
        </div>
      </header>

      {/* 正文 */}
      <main className="px-4 pb-28 pt-8 sm:pt-10">
        {tocError ? (
          <div className="mx-auto max-w-[600px] py-20 text-center" style={{ color: theme.muted }}>
            <p className="text-[14px]">{tocError}</p>
            <Link
              href={`/projects/${projectId}/chapters/1`}
              className="mt-4 inline-block text-[13px] underline underline-offset-4"
              style={{ color: theme.accent }}
            >
              去写作台
            </Link>
          </div>
        ) : loadingChapter ? (
          <div className="mx-auto max-w-[600px] space-y-3 py-10" aria-busy>
            {[92, 88, 95, 70, 96, 84, 90].map((w, i) => (
              <div
                key={i}
                className="h-4 animate-pulse rounded"
                style={{ width: `${w}%`, background: theme.line }}
              />
            ))}
          </div>
        ) : editing ? (
          <div className="mx-auto" style={{ maxWidth: `${settings.width}ch` }}>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
              className="min-h-[62vh] w-full resize-y rounded-xl border p-4 outline-none focus:ring-2"
              style={{
                background: theme.surface,
                borderColor: theme.line,
                color: theme.text,
                fontFamily: font,
                fontSize: `${Math.max(16, settings.fontSize)}px`,
                lineHeight: settings.lineHeight,
              }}
            />
            <div className="mt-2 flex items-center justify-between text-[12px]" style={{ color: theme.muted }}>
              <span>约 {draftCount} 字（至少 200 字才能保存）</span>
              <span>保存后标记为「待复核」，章纲标记为「待重新对齐」</span>
            </div>
          </div>
        ) : chapter ? (
          <article
            className="mx-auto"
            style={{
              maxWidth: `${settings.width}ch`,
              fontFamily: font,
              fontSize: `${settings.fontSize}px`,
              lineHeight: settings.lineHeight,
            }}
          >
            {chapter.title ? (
              <h1
                className="mx-auto mb-8 line-clamp-2 max-w-[42em] text-center font-medium"
                style={{ fontSize: "1.4em", letterSpacing: "0.02em" }}
                title={chapter.title}
              >
                {chapter.title}
              </h1>
            ) : null}
            <div className="reader-body">
              {paragraphs.length ? (
                paragraphs.map((p, i) => <p key={i}>{p}</p>)
              ) : (
                <p style={{ color: theme.muted, textIndent: 0 }}>这一章还没有正文。</p>
              )}
            </div>
            <div className="mt-12 flex items-center justify-between border-t pt-4 text-[12px]" style={{ borderColor: theme.line, color: theme.muted }}>
              <span>{chapter.wordCount} 字 · {STATUS_TEXT[chapter.status] ?? chapter.status}</span>
              <button
                type="button"
                onClick={startEdit}
                className="underline underline-offset-4"
                style={{ color: theme.accent }}
              >
                编辑这一章
              </button>
            </div>
          </article>
        ) : null}
      </main>

      {/* 底部翻页 */}
      {!editing && !tocError ? (
        <nav
          className="fixed inset-x-0 bottom-0 z-20 backdrop-blur"
          style={{ background: theme.surface, borderTop: `1px solid ${theme.line}` }}
        >
          <div className="mx-auto flex h-12 max-w-[1280px] items-center justify-between px-3">
            <button
              type="button"
              onClick={() => go(prevIdx)}
              disabled={prevIdx == null}
              className="h-8 rounded-lg px-3 text-[12px] transition-colors disabled:opacity-35"
              style={{ color: theme.text }}
            >
              ← 上一章
            </button>
            <span className="text-[11px]" style={{ color: theme.muted }}>
              {pos >= 0 ? `${pos + 1} / ${toc.length}` : ""}
            </span>
            <button
              type="button"
              onClick={() => go(nextIdx)}
              disabled={nextIdx == null}
              className="h-8 rounded-lg px-3 text-[12px] transition-colors disabled:opacity-35"
              style={{ color: theme.text }}
            >
              下一章 →
            </button>
          </div>
        </nav>
      ) : null}

      {/* 目录抽屉 */}
      {showToc ? (
        <div className="fixed inset-0 z-40" role="dialog" aria-label="目录">
          <button
            type="button"
            aria-label="关闭目录"
            onClick={() => setShowToc(false)}
            className="absolute inset-0"
            style={{ background: "rgba(0,0,0,.45)" }}
          />
          <div
            className="absolute inset-y-0 left-0 flex w-[86vw] max-w-[360px] flex-col shadow-2xl"
            style={{ background: theme.bg, borderRight: `1px solid ${theme.line}` }}
          >
            <div className="flex h-12 items-center justify-between px-4" style={{ borderBottom: `1px solid ${theme.line}` }}>
              <span className="text-[13px] font-medium">目录 · 共 {toc.length} 章</span>
              <button type="button" onClick={() => setShowToc(false)} className="text-[13px]" style={{ color: theme.muted }}>
                关闭
              </button>
            </div>
            <div className="flex-1 overflow-y-auto py-2">
              {toc.map((c) => (
                <button
                  key={c.chapterIdx}
                  type="button"
                  onClick={() => go(c.chapterIdx)}
                  className="flex w-full items-baseline gap-2 px-4 py-2.5 text-left transition-colors"
                  style={{
                    background: c.chapterIdx === idx ? theme.surface : "transparent",
                    color: c.chapterIdx === idx ? theme.text : theme.muted,
                  }}
                >
                  <span className="w-10 shrink-0 text-[11px] tabular-nums">{c.chapterIdx}</span>
                  <span className="line-clamp-1 flex-1 text-[13px]">{c.title || `第 ${c.chapterIdx} 章`}</span>
                  <span className="shrink-0 text-[11px] tabular-nums">{c.wordCount} 字</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {/* 设置抽屉 */}
      {showSettings ? (
        <div className="fixed inset-0 z-40" role="dialog" aria-label="阅读设置">
          <button
            type="button"
            aria-label="关闭设置"
            onClick={() => setShowSettings(false)}
            className="absolute inset-0"
            style={{ background: "rgba(0,0,0,.45)" }}
          />
          <div
            className="absolute inset-y-0 right-0 w-[86vw] max-w-[340px] overflow-y-auto px-5 py-4 shadow-2xl"
            style={{ background: theme.bg, borderLeft: `1px solid ${theme.line}` }}
          >
            <div className="mb-5 flex items-center justify-between">
              <span className="text-[13px] font-medium">阅读设置</span>
              <button type="button" onClick={() => setShowSettings(false)} className="text-[13px]" style={{ color: theme.muted }}>
                关闭
              </button>
            </div>

            <SettingRow label={`字号 ${settings.fontSize}px`}>
              <input
                type="range"
                min={15}
                max={28}
                step={1}
                value={settings.fontSize}
                onChange={(e) => setSettings((s) => ({ ...s, fontSize: Number(e.target.value) }))}
                className="w-full accent-current"
                style={{ accentColor: theme.accent }}
              />
            </SettingRow>

            <SettingRow label={`行距 ${settings.lineHeight.toFixed(2)}`}>
              <input
                type="range"
                min={1.5}
                max={2.4}
                step={0.05}
                value={settings.lineHeight}
                onChange={(e) => setSettings((s) => ({ ...s, lineHeight: Number(e.target.value) }))}
                className="w-full"
                style={{ accentColor: theme.accent }}
              />
            </SettingRow>

            <SettingRow label={`版心宽度 ${settings.width} 字`}>
              <input
                type="range"
                min={48}
                max={100}
                step={4}
                value={settings.width}
                onChange={(e) => setSettings((s) => ({ ...s, width: Number(e.target.value) }))}
                className="w-full"
                style={{ accentColor: theme.accent }}
              />
            </SettingRow>

            <SettingRow label="字体">
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    ["prose", "宋体（衬线）"],
                    ["ui", "黑体（无衬线）"],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setSettings((s) => ({ ...s, font: k }))}
                    className="rounded-lg border px-2 py-2 text-[12px] transition-colors"
                    style={{
                      borderColor: settings.font === k ? theme.accent : theme.line,
                      color: settings.font === k ? theme.text : theme.muted,
                      fontFamily: k === "prose" ? FONT_PROSE : FONT_UI,
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </SettingRow>

            <SettingRow label="主题">
              <div className="grid grid-cols-4 gap-2">
                {(Object.keys(THEMES) as Theme[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setSettings((s) => ({ ...s, theme: k }))}
                    className="flex flex-col items-center gap-1 rounded-lg border px-1 py-2"
                    style={{ borderColor: settings.theme === k ? theme.accent : theme.line }}
                  >
                    <span
                      className="h-5 w-5 rounded-full border"
                      style={{ background: THEMES[k].bg, borderColor: THEMES[k].line }}
                    />
                    <span className="text-[11px]" style={{ color: theme.muted }}>
                      {THEMES[k].label}
                    </span>
                  </button>
                ))}
              </div>
            </SettingRow>

            <p className="mt-6 text-[11px] leading-relaxed" style={{ color: theme.muted }}>
              设置和阅读进度只存在这台设备的浏览器里。← → 键翻页，Esc 关闭面板。
            </p>
          </div>
        </div>
      ) : null}

      {/* Toast */}
      {toast ? (
        <div
          className="fixed bottom-16 left-1/2 z-50 -translate-x-1/2 rounded-full px-4 py-2 text-[12px] shadow-lg"
          style={{ background: "rgba(20,16,30,.92)", color: "#F2EEF9", border: "1px solid rgba(168,134,232,.35)" }}
          role="status"
        >
          {toast}
        </div>
      ) : null}
    </div>
  );
}

function SettingRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-5">
      <div className="mb-2 text-[12px]" style={{ opacity: 0.8 }}>
        {label}
      </div>
      {children}
    </div>
  );
}
