"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EmptyState, PageHeader, Panel } from "@/components/ui/primitives";

interface BlockState {
  key: string;
  label: string;
  content: unknown;
  status: string;
  genRevision: number;
  validation: { ok: boolean; error?: string };
  editedBy: string;
}
interface OverviewState {
  draftId: string | null;
  revision: number;
  status: string;
  blocks: BlockState[];
  confirmed: number;
  total: number;
  readyToCommit: boolean;
}

const FIELD_LABELS: Record<string, string> = {
  oneLine: "一句话",
  targetReader: "目标读者",
  differentiator: "差异点",
  text: "内容",
  acts: "三幕",
  ending: "结局",
  stakes: "赌注",
  rules: "规则",
  geography: "地理",
  history: "历史",
  taboos: "禁忌",
  resource: "资源",
  levels: "阶位",
  ceiling: "上限",
  items: "条目",
  name: "名称",
  identity: "身份",
  want: "目标",
  flaw: "缺陷",
  bottomLine: "底线",
  arc: "人物弧",
  voice: "声线",
  type: "类型",
  trigger: "触发",
  effect: "效果",
  limits: "限制",
  cost: "代价",
  weakness: "弱点",
  growthLadder: "成长阶梯",
  revealChapter: "亮相章",
  antiInflation: "防膨胀",
  firstScene: "开场",
  inciting: "激励事件",
  firstPayoff: "首次爽点",
  chapter1End: "第1章末",
  beats: "节拍",
  candidates: "候选",
  role: "定位",
  relation: "关系",
  goal: "目标",
  exit: "退场",
  stance: "立场",
  firstAppearEstimate: "首现章",
  desc: "说明",
  stage: "阶段",
  ability: "能力",
  unlockAtChapter: "解锁章",
  rule: "规则",
  constraint: "限制",
  consequence: "后果",
  why: "理由",
  fromChapter: "起",
  toChapter: "止",
  intensity: "强度",
};

function humanize(key: string): string {
  return FIELD_LABELS[key] ?? key;
}

function ValueView({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="text-faint">—</span>;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return <span className="text-ink">{String(value)}</span>;
  }
  if (Array.isArray(value)) {
    return (
      <ul className="space-y-1.5">
        {value.map((v, i) => (
          <li key={i} className="flex gap-2.5">
            <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-primary/60" />
            <span className="flex-1">
              <ValueView value={v} />
            </span>
          </li>
        ))}
      </ul>
    );
  }
  const obj = value as Record<string, unknown>;
  return (
    <div className="space-y-1.5">
      {Object.entries(obj).map(([k, v]) => (
        <div key={k} className="flex gap-3">
          <span className="w-24 shrink-0 pt-0.5 text-micro text-faint">{humanize(k)}</span>
          <span className="flex-1">
            <ValueView value={v} />
          </span>
        </div>
      ))}
    </div>
  );
}

/** 书名/简介这种多候选块，必须能选——否则「确认」确认的是哪一个说不清 */
function CandidateList({ block, onPick }: { block: BlockState; onPick: (i: number) => void }) {
  const content = block.content as { candidates?: { text: string; why?: string }[]; chosen?: number } | null;
  if (!content?.candidates?.length) {
    return <p className="text-small text-muted">没有候选内容</p>;
  }
  const chosen = typeof content.chosen === "number" ? content.chosen : -1;
  const isBlurb = block.key === "blurb";
  return (
    <div className="space-y-2.5">
      <div className="flex items-baseline justify-between">
        <p className="text-micro text-muted">选一个作为正式内容（{content.candidates.length} 个候选）</p>
        <span className="text-micro text-faint">{chosen >= 0 ? `已选第 ${chosen + 1} 个` : "尚未选择"}</span>
      </div>
      {content.candidates.map((c, i) => {
        const on = i === chosen;
        return (
          <button
            key={i}
            onClick={() => onPick(i)}
            className={`w-full cursor-pointer rounded-lg border px-3.5 py-3 text-left transition-colors ${
              on ? "border-primary/60 bg-primary/10" : "border-line bg-surface2 hover:border-primary/40 hover:bg-elevated"
            }`}
          >
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div
                  className={`${isBlurb ? "text-small leading-[1.8]" : "text-body"} whitespace-pre-wrap text-ink`}
                >
                  {c.text}
                </div>
                {c.why && <div className="mt-1.5 text-micro leading-relaxed text-faint">{c.why}</div>}
              </div>
              <span className={`shrink-0 text-micro ${on ? "text-primary" : "text-faint"}`}>
                {on ? "✓ 已选" : "选这个"}
              </span>
            </div>
          </button>
        );
      })}
      {chosen < 0 && (
        <p className="rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-micro text-warn">
          还没选。点一个候选，再点右上角「确认这块」。
        </p>
      )}
    </div>
  );
}

export default function OverviewPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params.id;

  const [state, setState] = useState<OverviewState | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [genLog, setGenLog] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number; batch: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/overview`, { cache: "no-store" });
    const json = (await res.json()) as {
      ok: boolean;
      data?: { state: OverviewState; title: string };
      error?: { message: string };
    };
    if (json.ok && json.data) {
      setState(json.data.state);
      setTitle(json.data.title);
    } else {
      setError(json.error?.message ?? "加载失败");
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [genLog]);

  async function generateAll() {
    setBusy(true);
    setError(null);
    setGenLog(["开始生成…"]);
    setProgress({ done: 0, total: 13, batch: "准备中" });
    try {
      const res = await fetch(`/api/projects/${id}/overview`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ onlyMissing: true }),
      });
      if (!res.ok || !res.body) {
        const j = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const evLine = frame.split("\n").find((l) => l.startsWith("event:"));
          const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!evLine || !dataLine) continue;
          const ev = evLine.slice(6).trim();
          const data = JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
          if (ev === "batch.start") {
            setGenLog((l) => [...l, `▸ 正在生成：${String(data.message)}`]);
            setProgress((p) => ({ done: p?.done ?? 0, total: 13, batch: String(data.message ?? "") }));
          }
          if (ev === "block.done") {
            setGenLog((l) => [...l, `  ✓ ${String(data.label ?? data.key)}`]);
            setProgress((p) => {
              const done = (p?.done ?? 0) + 1;
              // 每 3 块拉一次，边生成边能看
              if (done % 3 === 0) void load();
              return { done, total: 13, batch: p?.batch ?? "" };
            });
          }
          if (ev === "batch.done") {
            setGenLog((l) => [...l, `✔ ${String(data.batch)} 完成`]);
            void load();
          }
          if (ev === "error") setGenLog((l) => [...l, `✖ ${String(data.message)}`]);
        }
      }
      await load();
      setGenLog((l) => [...l, "全部完成"]);
    } catch (e) {
      setError((e as Error).message);
      setGenLog((l) => [...l, `✖ ${(e as Error).message}`]);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  /** 书名/简介是多候选，得让用户选一个——不然"确认"确认的是哪个都不清楚 */
  async function pickCandidate(block: { key: string; content: unknown }, idx: number) {
    const content = block.content as { candidates?: unknown[]; chosen?: number };
    if (!content?.candidates) return;
    setError(null);
    const res = await fetch(`/api/projects/${id}/overview/blocks/${block.key}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: { ...content, chosen: idx }, status: "edited" }),
    });
    const json = (await res.json()) as { ok: boolean; data?: { state: OverviewState }; error?: { message: string } };
    if (!json.ok) setError(json.error?.message ?? "选择失败");
    if (json.data) setState(json.data.state);
  }

  async function saveBlock(key: string, status: "edited" | "confirmed") {
    setError(null);
    try {
      const content = JSON.parse(draft) as unknown;
      const res = await fetch(`/api/projects/${id}/overview/blocks/${key}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, status }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { state: OverviewState }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "保存失败");
      if (json.data) setState(json.data.state);
      setEditing(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function confirmBlock(key: string) {
    const block = state?.blocks.find((b) => b.key === key);
    if (!block) return;
    setError(null);
    const res = await fetch(`/api/projects/${id}/overview/blocks/${key}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: block.content, status: "confirmed" }),
    });
    const json = (await res.json()) as { ok: boolean; data?: { state: OverviewState }; error?: { message: string } };
    if (!json.ok) setError(json.error?.message ?? "确认失败");
    if (json.data) setState(json.data.state);
  }

  async function regenBlock(key: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/overview/blocks/${key}/regen`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: { state: OverviewState }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "重生成失败");
      if (json.data) setState(json.data.state);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/overview/commit`, { method: "POST" });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { result: { settings: number; characters: number; title: string; warnings?: string[] } };
        error?: { message: string };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "提交失败");
      const warnings = json.data?.result.warnings ?? [];
      if (warnings.length > 0) {
        dialogAlert(
          `提交成功，但有跨块一致性提示：\n${warnings.join("\n")}\n\n已写入设定提示，建议回到对应块补一句后再继续。`,
        );
      }
      router.push(`/projects/${id}/opening`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const blocks = state?.blocks ?? [];
  const pending = useMemo(() => blocks.filter((b) => b.status !== "confirmed"), [blocks]);
  const active = blocks.find((b) => b.key === activeKey) ?? blocks[0];

  return (
    <>
      <PageHeader
        kicker={title || "未命名作品"}
        title="总览"
        desc="13 块完整设定，逐块确认后提交。提交后大纲与正文都必须遵守这些设定。"
        actions={
          <>
            <span className="chip tabular-nums">
              已确认 {state?.confirmed ?? 0}/{state?.total ?? 13}
            </span>
            <button className="btn-secondary" onClick={generateAll} disabled={busy}>
              {busy ? "生成中…" : state?.draftId ? "补齐未生成的" : "生成总览"}
            </button>
            <button
              className="btn-primary"
              onClick={commit}
              disabled={busy || !state?.readyToCommit}
              title={state?.readyToCommit ? "" : "还有块未确认"}
            >
              提交并生成设定条目 →
            </button>
          </>
        }
      />

      {progress && (
        <div className="mb-5 rounded-lg border border-accent/30 bg-accent/10 px-4 py-3">
          <div className="flex items-baseline justify-between">
            <span className="text-small text-accent">
              正在生成 · {progress.batch || "…"}
              <span className="ml-2 text-micro text-muted">已出 {progress.done} 块，约 30–90 秒</span>
            </span>
            <span className="text-micro tabular-nums text-muted">
              {progress.done}/{progress.total}
            </span>
          </div>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-elevated">
            <div
              className="h-full rounded-full bg-accent transition-all duration-300"
              style={{ width: `${Math.max(4, (progress.done / progress.total) * 100)}%` }}
            />
          </div>
        </div>
      )}

      {error && (
        <div className="mb-5 rounded-lg border border-danger/30 bg-danger/10 px-4 py-3 text-small text-danger">
          {error}
        </div>
      )}

      {genLog.length > 0 && (
        <div
          ref={logRef}
          className="mb-5 max-h-32 overflow-auto rounded-lg border border-line bg-surface2 px-4 py-3 font-mono text-micro leading-relaxed text-muted"
        >
          {genLog.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[236px_minmax(0,1fr)]">
        <aside className="lg:sticky lg:top-[60px] lg:self-start">
          <Panel bodyClass="p-2">
            <nav className="space-y-0.5">
              {blocks.map((b) => {
                const on = active?.key === b.key;
                return (
                  <button
                    key={b.key}
                    onClick={() => {
                      setActiveKey(b.key);
                      setEditing(null);
                    }}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-small transition-colors ${
                      on ? "bg-primary/10 text-ink" : "text-muted hover:bg-elevated hover:text-ink2"
                    }`}
                  >
                    <span className="truncate">{b.label}</span>
                    <span
                      className={`shrink-0 text-micro ${
                        b.status === "confirmed"
                          ? "text-ok"
                          : b.status === "empty"
                            ? "text-faint/60"
                            : b.validation.ok
                              ? "text-warn"
                              : "text-danger"
                      }`}
                      title={b.validation.error ?? ""}
                    >
                      {b.status === "confirmed" ? "✓ 已确认" : b.status === "empty" ? "—" : b.validation.ok ? "○ 待确认" : "! 有问题"}
                    </span>
                  </button>
                );
              })}
            </nav>
            <div className="mt-2 flex items-center justify-between rounded-md bg-surface2 px-3 py-2 text-micro text-muted">
              <span>待确认</span>
              <span className="tabular-nums text-ink2">{pending.length} 块</span>
            </div>
          </Panel>
        </aside>

        <Panel
          title={active?.label ?? "设定块"}
          desc={
            active
              ? `第 ${active.genRevision} 版 · ${active.editedBy === "user" ? "人工修改" : "AI 生成"}${
                  active.validation.ok ? "" : ` · ${active.validation.error ?? "校验未通过"}`
                }`
              : undefined
          }
          actions={
            active && active.status !== "empty" ? (
              <>
                {editing === active.key ? (
                  <>
                    <button className="btn-quiet btn-sm" onClick={() => setEditing(null)}>
                      取消
                    </button>
                    <button className="btn-primary btn-sm" onClick={() => saveBlock(active.key, "edited")}>
                      保存
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      className="btn-quiet btn-sm"
                      onClick={() => {
                        setEditing(active.key);
                        setDraft(JSON.stringify(active.content, null, 2));
                      }}
                    >
                      编辑
                    </button>
                    <button className="btn-quiet btn-sm" onClick={() => regenBlock(active.key)} disabled={busy}>
                      重生成
                    </button>
                    <button
                      className="btn-secondary btn-sm"
                      onClick={() => confirmBlock(active.key)}
                      disabled={active.status === "confirmed" || !active.validation.ok}
                    >
                      {active.status === "confirmed" ? "已确认" : "确认这块"}
                    </button>
                  </>
                )}
              </>
            ) : undefined
          }
          bodyClass="p-5"
        >
          {!active || active.status === "empty" ? (
            <EmptyState
              title="还没有内容"
              desc="点右上角「生成总览」，会分两批生成 13 块设定。"
              action={
                <button className="btn-primary btn-sm" onClick={generateAll} disabled={busy}>
                  {busy ? "生成中…" : "开始生成"}
                </button>
              }
            />
          ) : editing === active.key ? (
            <>
              <textarea
                className="input min-h-[420px] resize-y font-mono text-small leading-relaxed"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                spellCheck={false}
              />
              <p className="mt-2 text-micro text-faint">
                这是该块的结构化数据。改完点「保存」，校验不通过会提示具体字段。
              </p>
            </>
          ) : active.key === "title" || active.key === "blurb" ? (
            <CandidateList block={active} onPick={(i) => pickCandidate(active, i)} />
          ) : (
            <div className="text-body leading-[1.85]">
              <ValueView value={active.content} />
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}
