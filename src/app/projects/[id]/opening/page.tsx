"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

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
    <main className="mx-auto max-w-6xl px-6 py-8">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <Link href={`/projects/${id}`} className="text-2xs text-muted hover:text-ink">
            ← 工作台
          </Link>
          <h1 className="mt-2 font-ui text-xl font-semibold">
            开篇方案 <span className="ml-2 text-sm font-normal text-muted">{title}</span>
          </h1>
          <p className="mt-1 text-xs text-muted">
            黄金三章的节拍表。<span className="text-ink">这一步是可选的</span>：不写也能直接让「章纲」生成第 1–3 章，伏笔 key
            天然和全书大纲同源，不会出现「前三章埋的伏笔大纲里没有」这种错位。
          </p>
          <p className="mt-1 text-2xs text-muted">
            已经写过前三章正文的话，也可以用「章纲」页的「一键修复」把错位的伏笔顺延到后面可写的章。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {confirmed && <span className="chip border-ok/40 text-ok">✓ 已确认</span>}
          <button className="btn-ghost" onClick={generate} disabled={busy || batchBusy}>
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
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {!plan?.planId ? (
        <div className="card px-6 py-20 text-center">
          <p className="text-sm text-muted">还没有开篇方案</p>
          <p className="mt-1 text-2xs text-muted/60">
            会按「第 1 章异常+金手指 / 第 2 章第一次小胜 / 第 3 章明确敌人+悬念」拆成三章节拍
          </p>
          <button className="btn-primary mt-4" onClick={generate} disabled={busy}>
            {busy ? "生成中…" : "生成开篇方案"}
          </button>
        </div>
      ) : (
        <>
          {(errors.length > 0 || warns.length > 0) && (
            <div className="mb-4 space-y-1.5">
              {errors.map((v, i) => (
                <div key={`e${i}`} className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                  必须修 · {v.field}：{v.message}
                </div>
              ))}
              {warns.map((v, i) => (
                <div key={`w${i}`} className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
                  建议 · {v.field}：{v.message}
                </div>
              ))}
            </div>
          )}

          {plan.contract && (
            <section className="card mb-4 p-4">
              <h2 className="mb-3 text-xs font-medium text-muted">开篇契约</h2>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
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
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="text-2xs text-muted">禁止：</span>
                  {plan.contract.forbidden.map((f) => (
                    <span key={f} className="chip border-danger/30 text-danger/90">
                      {f}
                    </span>
                  ))}
                </div>
              )}
            </section>
          )}

          <div className="grid gap-3 lg:grid-cols-3">
            {plan.chapters.map((ch) => (
              <section key={ch.chapterIdx} className="card p-4">
                <div className="flex items-baseline justify-between">
                  <h3 className="font-ui text-sm font-medium text-ink">第 {ch.chapterIdx} 章</h3>
                  <span className="chip text-2xs">{ch.hookType || "未定"}</span>
                </div>
                {ch.hookText && (
                  <p className="mt-2 border-l-2 border-accent/50 pl-2 text-2xs leading-relaxed text-accent/90">
                    章末：{ch.hookText}
                  </p>
                )}
                <div className="mt-3 space-y-2.5">
                  {ch.beats.map((b, i) => (
                    <div key={i} className="rounded-lg border border-line bg-elevated px-2.5 py-2">
                      <div className="flex items-center justify-between">
                        <span className={`text-2xs font-medium ${BEAT_COLOR[b.beatType] ?? "text-muted"}`}>
                          {BEAT_LABEL[b.beatType] ?? b.beatType}
                        </span>
                        <span className="text-2xs text-muted/60">{b.wordBudget} 字</span>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-ink">{b.goal}</p>
                      {b.conflict && <p className="mt-0.5 text-2xs text-muted">阻力：{b.conflict}</p>}
                      {b.cast.length > 0 && (
                        <p className="mt-0.5 text-2xs text-muted/70">出场：{b.cast.join("、")}</p>
                      )}
                      {b.mustHit.length > 0 && (
                        <ul className="mt-1 space-y-0.5">
                          {b.mustHit.map((m, j) => (
                            <li key={j} className="flex gap-1 text-2xs text-muted">
                              <span className="text-ok">✓</span>
                              <span>{m}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>

          <section className="card mt-4 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-xs font-medium text-muted">黄金三章正文</h2>
                <p className="mt-1 text-2xs text-muted/70">
                  串行生成：后一章会读取前一章正文与摘要。中断不丢稿，已写部分会保存。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {batchBusy ? (
                  <button className="btn-ghost" onClick={stopBatch}>
                    停止
                  </button>
                ) : (
                  <>
                    {missing.length > 0 && (
                      <button
                        className="btn-primary"
                        onClick={generateOpening}
                        disabled={!confirmed || busy || canonBusy}
                        title={confirmed ? "" : "先确认开篇方案"}
                      >
                        生成第 {missing.join("、")} 章
                      </button>
                    )}
                    {written.length > 0 && (
                      <button className="btn-ghost" onClick={extractCanon} disabled={busy || canonBusy}>
                        {canonBusy ? "抽取中…" : "抽取开篇契约"}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {!confirmed && (
              <p className="mt-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-1.5 text-2xs text-warn">
                方案确认后才能生成正文。
              </p>
            )}

            <div className="mt-3 grid gap-2 sm:grid-cols-3">
              {[1, 2, 3].map((i) => {
                const c = chapters.find((x) => x.chapterIdx === i);
                const isWriting = batchBusy && batchIdx === i;
                return (
                  <div key={i} className="rounded-lg border border-line bg-elevated px-3 py-2.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs text-ink">第 {i} 章</span>
                      {isWriting ? (
                        <span className="text-2xs text-accent">生成中 · {batchChars} 字</span>
                      ) : c && c.wordCount > 300 ? (
                        <span className="text-2xs text-ok">✓ {c.wordCount} 字</span>
                      ) : (
                        <span className="text-2xs text-muted/70">未写</span>
                      )}
                    </div>
                    <div className={`mt-0.5 text-2xs ${c && c.wordCount > 300 ? "text-ok/80" : "text-muted/60"}`}>
                      {isWriting ? "正在写这一章…" : c ? CHAPTER_STATUS[c.status] ?? c.status : "—"}
                    </div>
                    <Link
                      href={`/projects/${id}/chapters/${i}`}
                      className="mt-1.5 inline-block text-2xs text-primary hover:underline"
                    >
                      {c && c.wordCount > 300 ? "打开编辑器 →" : "去写这一章 →"}
                    </Link>
                  </div>
                );
              })}
            </div>

            {canon && (
              <div className="mt-3 rounded-lg border border-primary/30 bg-primary/8 px-3 py-2 text-2xs text-primary">
                开篇契约 v{canon.revision}：{canon.constraints} 条锁定约束，覆盖 {canon.chapterCount} 章正文
              </div>
            )}

            {batchError && (
              <div className="mt-3 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                {batchError}
              </div>
            )}
            {batchNotice && (
              <div className="mt-3 rounded-lg border border-ok/40 bg-ok/10 px-3 py-2 text-xs text-ok">
                {batchNotice}
              </div>
            )}

            {batchBusy && batchText && (
              <div className="mt-3">
                <div className="mb-1 text-2xs text-muted">
                  第 {batchIdx} 章 · 实时正文（末尾预览）
                </div>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-[#1d1622] p-3 font-prose text-xs leading-relaxed text-ink">
                  {batchText.slice(-1500)}
                </pre>
              </div>
            )}
          </section>

          <div className="mt-5 flex items-center justify-between rounded-lg border border-line bg-elevated px-4 py-3">
            <div className="text-xs text-muted">
              {!confirmed
                ? "确认后会把这三章固化成章纲占位行，正文必须按它写"
                : missing.length > 0
                  ? `方案已确认，还差第 ${missing.join("、")} 章正文`
                  : canon
                    ? `开篇契约已锁定 ${canon.constraints} 条约束，可以排全书大纲了`
                    : "三章已写完，抽取开篇契约后即可进入全书大纲"}
            </div>
            {!confirmed ? (
              <span className="btn-ghost pointer-events-none text-2xs opacity-40">下一步：黄金三章 →</span>
            ) : missing.length > 0 ? (
              <Link href={`/projects/${id}/chapters/${missing[0]}`} className="btn-ghost text-2xs">
                下一步：写第 {missing[0]} 章 →
              </Link>
            ) : canon ? (
              <Link href={`/projects/${id}/outline`} className="btn-ghost text-2xs">
                下一步：全书大纲 →
              </Link>
            ) : (
              <button className="btn-ghost text-2xs" onClick={extractCanon} disabled={canonBusy}>
                {canonBusy ? "抽取中…" : "下一步：抽取开篇契约 →"}
              </button>
            )}
          </div>
        </>
      )}
    </main>
  );
}

function Field({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <div className="text-2xs text-muted">{label}</div>
      <div className="mt-0.5 text-xs leading-relaxed text-ink">{value}</div>
      {sub && <div className="mt-0.5 text-2xs text-muted/60">{sub}</div>}
    </div>
  );
}
