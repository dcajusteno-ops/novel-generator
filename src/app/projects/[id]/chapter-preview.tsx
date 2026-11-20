"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

interface ChapterPayload {
  chapter: {
    chapterIdx: number;
    title: string;
    content: string;
    wordCount: number;
    status: string;
    version: number;
  } | null;
  outline: { goal: string } | null;
}

const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  streaming: "生成中",
  generated: "已生成",
  needs_review: "待审阅",
  accepted: "已通过",
  deslopped: "已去AI味",
};

interface Props {
  projectId: string;
  chapterIdx: number;
  /** 折叠时显示多少字，默认 1200 */
  maxChars?: number;
}

/** 列表内嵌正文预览：不离开当前页就能看内容 */
export function ChapterPreview({ projectId, chapterIdx, maxChars = 1200 }: Props) {
  const [data, setData] = useState<ChapterPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${projectId}/chapters/${chapterIdx}`, { cache: "no-store" });
        const json = (await res.json()) as {
          ok: boolean;
          data?: ChapterPayload;
          error?: { message: string };
        };
        if (!alive) return;
        if (!json.ok || !json.data) throw new Error(json.error?.message ?? "加载失败");
        setData(json.data);
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    })();
    return () => {
      alive = false;
    };
  }, [projectId, chapterIdx]);

  if (error) {
    return (
      <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-2xs text-danger">
        正文加载失败：{error}
      </div>
    );
  }

  if (!data) {
    return <div className="rounded-lg border border-line bg-elevated px-3 py-2 text-2xs text-muted">正文加载中…</div>;
  }

  const ch = data.chapter;
  if (!ch?.content) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-elevated px-3 py-2">
        <span className="text-2xs text-muted">这一章还没有正文</span>
        <Link href={`/projects/${projectId}/chapters/${chapterIdx}`} className="text-2xs text-primary hover:underline">
          去写这一章 →
        </Link>
      </div>
    );
  }

  const long = ch.content.length > maxChars;
  const text = expanded || !long ? ch.content : `${ch.content.slice(0, maxChars)}…`;

  return (
    <div className="rounded-lg border border-line bg-[#1d1622] p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-2xs text-ink">第 {ch.chapterIdx} 章</span>
        {ch.title && <span className="min-w-0 flex-1 truncate text-2xs text-muted">{ch.title}</span>}
        <span className="text-2xs text-ok">{ch.wordCount} 字</span>
        <span className="chip text-[10px]">{STATUS_LABEL[ch.status] ?? ch.status}</span>
        <span className="text-[10px] text-muted/50">v{ch.version}</span>
        {long && (
          <button className="text-2xs text-primary hover:underline" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "收起" : "展开全文"}
          </button>
        )}
        <Link
          href={`/projects/${projectId}/chapters/${chapterIdx}`}
          className="text-2xs text-primary hover:underline"
        >
          打开编辑器 →
        </Link>
      </div>

      {data.outline?.goal && (
        <div className="mb-2 rounded border border-line/60 bg-elevated px-2 py-1 text-[10px] leading-relaxed text-muted">
          本章目标：{data.outline.goal}
        </div>
      )}

      <pre
        className={`whitespace-pre-wrap font-prose text-[14px] leading-[1.9] text-ink/90 ${
          expanded ? "max-h-[520px] overflow-auto" : "max-h-72 overflow-auto"
        }`}
      >
        {text}
      </pre>
    </div>
  );
}
