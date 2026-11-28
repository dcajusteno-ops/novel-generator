"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { EmptyState, PageHeader, Panel } from "@/components/ui/primitives";

interface Beat {
  beatType: string;
  goal: string;
  conflict: string;
  emotion?: string;
  wordBudget: number;
  cast: string[];
  foreshadowOps?: { key: string; action: string }[];
  mustHit: string[];
}
interface ChapterPlan {
  chapterIdx: number;
  hookType: string;
  hookText: string;
  beats: Beat[];
}
interface Contract {
  coreConflict: string;
  gfReveal: { chapter: number; mode: string; firstEffect: string; cost: string };
  firstPayoff: { chapter: number; type: string };
  stakes: string;
  protagonistDecision: string;
  forbidden: string[];
  wordBudget: number[];
}
interface PlanState {
  planId: string | null;
  status: string;
  revision: number;
  contract: Contract | null;
  chapters: ChapterPlan[];
  validation: { level: string; field: string; message: string }[];
  canConfirm: boolean;
}
interface ChapterStat {
  chapterIdx: number;
  title: string;
  wordCount: number;
  status: string;
}
interface CanonState {
  revision: number;
  chapterCount: number;
  constraints: number;
}
interface OpeningData {
  plan: PlanState;
  project: { id: string; title: string; phase: string };
  chapters: ChapterStat[];
  canon: CanonState | null;
}

const BEAT_LABEL: Record<string, string> = {
  hook: "钩子",
  setup: "铺垫",
  turn: "转折",
  payoff: "爽点",
  cliff: "悬念",
  reveal: "揭示",
};

const BEAT_COLOR: Record<string, string> = {
  hook: "text-primary",
  setup: "text-muted",
  turn: "text-warn",
  payoff: "text-ok",
  cliff: "text-accent",
  reveal: "text-[#8fb8e0]",
};

const CHAPTER_STATUS: Record<string, string> = {
  draft: "草稿",
  streaming: "生成中",
  generated: "已生成",
  needs_review: "待审阅",
  accepted: "已通过",
  deslopped: "已去 AI 味",
};

export default function OpeningPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [plan, setPlan] = useState<PlanState | null>(null);
  const [title, setTitle] = useState("");
  const [chapters, setChapters] = useState<ChapterStat[]>([]);
  const [canon, setCanon] = useState<CanonState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 黄金三章批量生成
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchIdx, setBatchIdx] = useState<number | null>(null);
  const [batchChars, setBatchChars] = useState(0);
  const [batchText, setBatchText] = useState("");
  const [batchNotice, setBatchNotice] = useState<string | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // 开篇契约抽取
  const [canonBusy, setCanonBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(`/api/projects/${id}/opening`, { cache: "no-store" });
    const json = (await res.json()) as { ok: boolean; data?: OpeningData; error?: { message: string } };
    if (json.ok && json.data) {
      setPlan(json.data.plan);
      setTitle(json.data.project.title);
      setChapters(json.data.chapters ?? []);
      setCanon(json.data.canon ?? null);
    } else setError(json.error?.message ?? "加载失败");
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function generate() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/opening/plan`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: { plan: PlanState }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "生成失败");
      if (json.data) setPlan(json.data.plan);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${id}/opening/plan/confirm`, { method: "POST" });
      const json = (await res.json()) as { ok: boolean; data?: { plan: PlanState }; error?: { message: string } };
      if (!json.ok) throw new Error(json.error?.message ?? "确认失败");
      if (json.data) setPlan(json.data.plan);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const written = chapters.filter((c) => c.wordCount > 300);
  const missing = [1, 2, 3].filter((i) => !written.some((c) => c.chapterIdx === i));

  async function generateOpening() {
    if (missing.length === 0) return;
    setBatchBusy(true);
    setBatchError(null);
    setBatchNotice(null);
    setBatchText("");
    setBatchChars(0);
    setBatchIdx(null);
    const ac = new AbortController();
    abortRef.current = ac;

    try {
      const res = await fetch(`/api/projects/${id}/opening/run`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ chapters: missing, extractCanon: false }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const j = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let acc = "";
      let finished = false;

      while (!finished) {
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

          if (ev === "chapter" && p.phase === "start") {
            acc = "";
            setBatchText("");
            setBatchIdx(Number(p.idx));
            setBatchChars(0);
          } else if (ev === "delta") {
            acc += String(p.delta ?? "");
            setBatchText(acc);
            setBatchChars(Number(p.len ?? acc.length));
          } else if (ev === "check") {
            // 单章体检完成：先把字数/状态写进章节卡，避免生成中途或后续章节失败时界面停留在「未写」
            const idx = Number(p.idx);
            const wc = Number(p.wordCount ?? 0);
            setChapters((prev) => {
              const next = prev.filter((c) => c.chapterIdx !== idx);
              next.push({
                chapterIdx: idx,
                title: "",
                wordCount: wc,
                status: String(p.verdict) === "fail" ? "needs_review" : "generated",
              });
              return next.sort((a, b) => a.chapterIdx - b.chapterIdx);
            });
          } else if (ev === "chapter" && p.phase === "done") {
            const idx = Number(p.idx);
            const wc = Number(p.wordCount ?? 0);
            setChapters((prev) => {
              const next = prev.filter((c) => c.chapterIdx !== idx);
              next.push({
                chapterIdx: idx,
                title: "",
                wordCount: wc,
                status: prev.find((c) => c.chapterIdx === idx)?.status ?? "generated",
              });
              return next.sort((a, b) => a.chapterIdx - b.chapterIdx);
            });
            setBatchNotice(`第 ${idx} 章写完：${wc} 字`);
          } else if (ev === "error") {
            throw new Error(String(p.message ?? "生成失败"));
          } else if (ev === "done") {
            finished = true;
          }
        }
      }

      await load();
      setBatchNotice("黄金三章已生成完毕，可逐章审阅或抽取开篇契约。");
    } catch (e) {
      const aborted = (e as Error).name === "AbortError" || ac.signal.aborted;
      if (aborted) {
        setBatchNotice("已停止。已写入的内容保留为草稿，可继续写。");
        await load();
      } else {
        setBatchError((e as Error).message);
      }
    } finally {
      setBatchBusy(false);
      setBatchIdx(null);
      abortRef.current = null;
      // 后面的章失败时，前面已完成的章必须仍然显示出来
      await load();
    }
  }

  function stopBatch() {
    abortRef.current?.abort();
  }

  async function extractCanon() {
    const list = written.map((c) => c.chapterIdx);
    if (list.length === 0) return;
    setCanonBusy(true);
    setBatchError(null);
    setBatchNotice(null);
    try {
      const res = await fetch(`/api/projects/${id}/opening/extract-canon`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chapters: list }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { constraints: number; droppedQuotes: number; revision: number };
        error?: { message: string };
      };
      if (!json.ok) throw new Error(json.error?.message ?? "抽取失败");
      const d = json.data!;
      setBatchNotice(
        `开篇契约 v${d.revision} 已生成：${d.constraints} 条约束${d.droppedQuotes ? `，丢弃 ${d.droppedQuotes} 条找不到原文的` : ""}。`,
      );
      await load();
    } catch (e) {
      setBatchError((e as Error).message);
    } finally {
      setCanonBusy(false);
    }
  }

  const confirmed = plan?.status === "confirmed";
  const errors = plan?.validation.filter((v) => v.level === "error") ?? [];
  const warns = plan?.validation.filter((v) => v.level === "warn") ?? [];

  return (
    <>
      <PageHeader
        kicker={title}
        title="开篇方案"
        desc="黄金三章的节拍表。这一步可选：不写也能直接让「章纲」生成第 1–3 章，伏笔 key 天然与全书大纲同源。"
        actions={
          <>
            {confirmed && <span className="chip border-ok/40 text-ok">✓ 已确认</span>}
            <button className="btn-secondary" onClick={generate} disabled={busy || batchBusy}>
              {busy ? "生成中…" : plan?.planId ? "重新生成" : "生成方案"}
            </button>
            <button
              className="btn-primary"
              onClick={confirm}
              disabled={busy || batchBusy || confirmed || !plan?.canConfirm}
              title={plan?.canConfirm ? "" : errors.length ? "有必须修的问题" : "先生成方案"}
            >
              确认方案 →
            </button>
          </>
        }
      />

      {error && (
        <div className="mb-5 rounded-lg border border-danger/30 bg-danger/10 px-4 py-3 text-small text-danger">
          {error}
        </div>
      )}

      {!plan?.planId ? (
        <Panel bodyClass="py-16">
          <EmptyState
            title="还没有开篇方案"
            desc="会按「第 1 章异常+金手指 / 第 2 章第一次小胜 / 第 3 章明确敌人+悬念」拆成三章节拍。"
            action={
              <button className="btn-primary" onClick={generate} disabled={busy}>
                {busy ? "生成中…" : "生成开篇方案"}
              </button>
            }
          />
        </Panel>
      ) : (
        <div className="space-y-5">
          {(errors.length > 0 || warns.length > 0) && (
            <div className="space-y-2">
              {errors.map((v, i) => (
                <div
                  key={`e${i}`}
                  className="rounded-lg border border-danger/30 bg-danger/10 px-4 py-2.5 text-small text-danger"
                >
                  必须修 · {v.field}：{v.message}
                </div>
              ))}
              {warns.map((v, i) => (
                <div
                  key={`w${i}`}
                  className="rounded-lg border border-warn/30 bg-warn/10 px-4 py-2.5 text-small text-warn"
                >
                  建议 · {v.field}：{v.message}
                </div>
              ))}
            </div>
          )}

          {plan.contract && (
            <Panel title="开篇契约" desc="这三章的硬性约定，后面每一章都要遵守。">
              <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="核心冲突" value={plan.contract.coreConflict} />
                <Field
                  label="金手指亮相"
                  value={`第 ${plan.contract.gfReveal.chapter} 章 · ${plan.contract.gfReveal.mode}`}
                  sub={`首效：${plan.contract.gfReveal.firstEffect}｜代价：${plan.contract.gfReveal.cost}`}
                />
                <Field
                  label="首个爽点"
                  value={`第 ${plan.contract.firstPayoff.chapter} 章 · ${plan.contract.firstPayoff.type}`}
                />
                <Field label="赌注" value={plan.contract.stakes} />
                <Field label="主角的关键决定" value={plan.contract.protagonistDecision} />
                <Field label="字数预算" value={plan.contract.wordBudget.join(" / ")} sub="三章分别" />
              </div>
              {plan.contract.forbidden.length > 0 && (
                <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-line pt-4">
                  <span className="mr-1 text-micro text-faint">禁止</span>
                  {plan.contract.forbidden.map((f) => (
                    <span key={f} className="chip border-danger/30 text-danger/90">
                      {f}
                    </span>
                  ))}
                </div>
              )}
            </Panel>
          )}

          <div className="grid gap-5 lg:grid-cols-3">
            {plan.chapters.map((ch) => (
              <Panel
                key={ch.chapterIdx}
                title={`第 ${ch.chapterIdx} 章`}
                actions={<span className="chip">{ch.hookType || "钩子未定"}</span>}
              >
                {ch.hookText && (
                  <p className="mb-3 border-l-2 border-accent/50 pl-3 text-small leading-relaxed text-accent/90">
                    章末：{ch.hookText}
                  </p>
                )}
                <div className="space-y-2.5">
                  {ch.beats.map((b, i) => (
                    <div key={i} className="inset px-3.5 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className={`text-micro font-medium ${BEAT_COLOR[b.beatType] ?? "text-muted"}`}>
                          {BEAT_LABEL[b.beatType] ?? b.beatType}
                        </span>
                        <span className="text-micro tabular-nums text-faint">{b.wordBudget} 字</span>
                      </div>
                      <p className="mt-1.5 text-small leading-relaxed text-ink">{b.goal}</p>
                      {b.conflict && <p className="mt-1 text-micro leading-relaxed text-muted">阻力：{b.conflict}</p>}
                      {b.cast.length > 0 && (
                        <p className="mt-0.5 text-micro text-faint">出场：{b.cast.join("、")}</p>
                      )}
                      {b.mustHit.length > 0 && (
                        <ul className="mt-1.5 space-y-1">
                          {b.mustHit.map((m, j) => (
                            <li key={j} className="flex gap-1.5 text-micro leading-relaxed text-muted">
                              <span className="text-ok">✓</span>
                              <span>{m}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              </Panel>
            ))}
          </div>

          <Panel
            title="黄金三章正文"
            desc="串行生成：后一章会读取前一章正文与摘要。中断不丢稿，已写部分会保存。"
            actions={
              batchBusy ? (
                <button className="btn-secondary btn-sm" onClick={stopBatch}>
                  停止生成
                </button>
              ) : (
                <>
                  {missing.length > 0 && (
                    <button
                      className="btn-primary btn-sm"
                      onClick={generateOpening}
                      disabled={!confirmed || busy || canonBusy}
                      title={confirmed ? "" : "先确认开篇方案"}
                    >
                      生成第 {missing.join("、")} 章
                    </button>
                  )}
                  {written.length > 0 && (
                    <button className="btn-quiet btn-sm" onClick={extractCanon} disabled={busy || canonBusy}>
                      {canonBusy ? "抽取中…" : "抽取开篇契约"}
                    </button>
                  )}
                </>
              )
            }
          >
            {!confirmed && (
              <p className="mb-3 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-micro text-warn">
                方案确认后才能生成正文。
              </p>
            )}

            <div className="grid gap-3 sm:grid-cols-3">
              {[1, 2, 3].map((i) => {
                const c = chapters.find((x) => x.chapterIdx === i);
                const isWriting = batchBusy && batchIdx === i;
                const done = c && c.wordCount > 300;
                return (
                  <div key={i} className="inset flex flex-col gap-1.5 px-4 py-3.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-small text-ink">第 {i} 章</span>
                      {isWriting ? (
                        <span className="text-micro tabular-nums text-accent">生成中 · {batchChars} 字</span>
                      ) : done ? (
                        <span className="text-micro tabular-nums text-ok">✓ {c.wordCount} 字</span>
                      ) : (
                        <span className="text-micro text-faint">未写</span>
                      )}
                    </div>
                    <div className={`text-micro ${done ? "text-ok/80" : "text-faint"}`}>
                      {isWriting ? "正在写这一章…" : c ? (CHAPTER_STATUS[c.status] ?? c.status) : "—"}
                    </div>
                    <Link
                      href={`/projects/${id}/chapters/${i}`}
                      className="mt-1 text-micro text-primary transition-colors hover:text-primary-hover"
                    >
                      {done ? "打开编辑器 →" : "去写这一章 →"}
                    </Link>
                  </div>
                );
              })}
            </div>

            {canon && (
              <div className="mt-3 rounded-lg border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-micro text-primary">
                开篇契约 v{canon.revision}：{canon.constraints} 条锁定约束，覆盖 {canon.chapterCount} 章正文
              </div>
            )}

            {batchError && (
              <div className="mt-3 rounded-lg border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-small text-danger">
                {batchError}
              </div>
            )}
            {batchNotice && (
              <div className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-3.5 py-2.5 text-small text-ok">
                {batchNotice}
              </div>
            )}

            {batchBusy && batchText && (
              <div className="mt-4">
                <div className="mb-1.5 text-micro text-faint">第 {batchIdx} 章 · 实时正文（末尾预览）</div>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface2 p-4 font-prose text-small leading-[1.9] text-ink">
                  {batchText.slice(-1500)}
                </pre>
              </div>
            )}
          </Panel>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-5 py-3.5">
            <div className="text-small text-muted">
              {!confirmed
                ? "确认后会把这三章固化成章纲占位行，正文必须按它写"
                : missing.length > 0
                  ? `方案已确认，还差第 ${missing.join("、")} 章正文`
                  : canon
                    ? `开篇契约已锁定 ${canon.constraints} 条约束，可以排全书大纲了`
                    : "三章已写完，抽取开篇契约后即可进入全书大纲"}
            </div>
            {!confirmed ? (
              <span className="btn-secondary btn-sm pointer-events-none opacity-40">下一步：黄金三章 →</span>
            ) : missing.length > 0 ? (
              <Link href={`/projects/${id}/chapters/${missing[0]}`} className="btn-secondary btn-sm">
                下一步：写第 {missing[0]} 章 →
              </Link>
            ) : canon ? (
              <Link href={`/projects/${id}/outline`} className="btn-secondary btn-sm">
                下一步：全书大纲 →
              </Link>
            ) : (
              <button className="btn-secondary btn-sm" onClick={extractCanon} disabled={canonBusy}>
                {canonBusy ? "抽取中…" : "下一步：抽取开篇契约 →"}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function Field({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <div className="text-micro text-faint">{label}</div>
      <div className="mt-1 text-small leading-relaxed text-ink">{value}</div>
      {sub && <div className="mt-1 text-micro text-faint">{sub}</div>}
    </div>
  );
}
