"use client";

import { useCallback, useEffect, useState } from "react";
import { dialogConfirm } from "@/components/ui/AppDialog";

interface StyleProfile {
  angle: string;
  hook: string;
  pov: string;
  tone: string;
  opening: string;
  pacing: { chapterChars: number; arcChaptersMin: number; arcChaptersMax: number; payoffEveryChapters: number };
  arcTitleStyle: string;
  chapterTitleRules: string[];
  titleExamples: string[];
  tropes: string[];
  taboos: string[];
}

interface SampleView {
  id: string;
  title: string;
  author: string | null;
  genre: string | null;
  intro: string | null;
  chapterCount: number;
  charCount: number;
  arcs: { name: string; from: number; to: number; chapters: number }[];
  titles: string[];
  profile: StyleProfile | null;
  profileModel: string | null;
  profileAt: number | null;
}

interface ProjectItem {
  id: string;
  title: string;
}

type ApiResp<T> = { ok: boolean; data?: T; error?: { message: string; hint?: string } };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const json = (await res.json()) as ApiResp<T>;
  if (!json.ok || json.data === undefined) throw new Error(json.error?.hint ?? json.error?.message ?? "请求失败");
  return json.data;
}

export default function SamplesPage() {
  const [samples, setSamples] = useState<SampleView[]>([]);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [path, setPath] = useState("");
  const [text, setText] = useState("");
  const [genre, setGenre] = useState("快穿");
  const [busy, setBusy] = useState<"" | "import" | "analyze" | "bind">("");
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [bindTarget, setBindTarget] = useState<string>("");

  const load = useCallback(async () => {
    const [s, p] = await Promise.all([
      call<{ samples: SampleView[] }>("/api/samples"),
      call<{ items: ProjectItem[] }>("/api/projects"),
    ]);
    setSamples(s.samples);
    setProjects(p.items);
  }, []);

  useEffect(() => {
    load().catch((e) => setErr((e as Error).message));
  }, [load]);

  async function doImport(byPath: boolean) {
    setBusy("import");
    setErr(null);
    setNote(null);
    try {
      const data = await call<{ sample: SampleView; analyzed: boolean; analyzeError?: string; hint?: string }>("/api/samples", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(byPath ? { path: path.trim(), genre } : { text, genre }),
      });
      await load();
      setNote(
        data.analyzed
          ? `导入成功：《${data.sample.title}》${data.sample.chapterCount} 章，画像已提炼。`
          : `导入成功：《${data.sample.title}》${data.sample.chapterCount} 章；画像提炼失败：${data.analyzeError ?? "未知原因"}（生成时会用结构兜底画像）`,
      );
      setPath("");
      setText("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function doAnalyze(id: string) {
    setBusy("analyze");
    setErr(null);
    setNote(null);
    try {
      const data = await call<{ sample: SampleView }>(`/api/samples/${id}/analyze`, { method: "POST" });
      await load();
      setNote(`画像已更新（模型：${data.sample.profileModel ?? "未知"}）。`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function doBind(sampleId: string, projectId: string) {
    setBusy("bind");
    setErr(null);
    setNote(null);
    try {
      await call(`/api/projects/${projectId}/style-sample`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sampleId }),
      });
      const p = projects.find((x) => x.id === projectId);
      setNote(`已把样书绑定到《${p?.title ?? projectId}》。这本书之后生成的大纲/章纲/正文都会带这本的画像。`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function doDelete(id: string) {
    const confirmed = await dialogConfirm({
      title: "删除样书",
      message: "只删画像与元数据，不影响任何作品正文。绑定了它的作品会自动解绑。",
      confirmText: "删除",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await call(`/api/samples/${id}`, { method: "DELETE" });
      await load();
      setNote("已删除。");
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <main className="mx-auto w-full max-w-content px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-ui text-h1 font-semibold">样板库</h1>
          <p className="mt-1 text-small text-muted">
            导入一本读者认可的同类书，系统提炼它的<strong className="text-ink">切入角度、节奏、爽点密度和章节标题命名法</strong>，
            之后新建的书绑上它，就照着这个「角度和手感」写 —— 学的是法，不复刻剧情。
          </p>
        </div>
      </div>

      {(note || err) && (
        <div
          className={`mt-4 rounded-lg border px-3 py-2 text-small ${
            err ? "border-danger/40 bg-danger/10 text-danger" : "border-success/40 bg-success/10 text-ink"
          }`}
        >
          {err ?? note}
        </div>
      )}

      <section className="panel mt-5 p-5">
        <h2 className="font-ui text-h3 font-semibold">导入样书</h2>
        <p className="mt-1 text-micro text-muted">
          支持番茄/起点等下载的整本 txt（行首「第1章 标题」即可）。4MB、千章的书也能直接吃。
        </p>

        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div>
            <label className="label" htmlFor="sample-path">
              方式一：本机文件路径
            </label>
            <div className="mt-1.5 flex gap-2">
              <input
                id="sample-path"
                className="input flex-1"
                placeholder="D:\\Users\\…\\某本快穿文.txt"
                value={path}
                onChange={(e) => setPath(e.target.value)}
              />
              <button className="btn-primary shrink-0" disabled={!!busy || !path.trim()} onClick={() => doImport(true)}>
                {busy === "import" && path ? "解析中…" : "导入"}
              </button>
            </div>
            <p className="mt-1 text-micro text-faint">路径是服务端所在机器的路径（跟运行本项目的电脑一致）。</p>
          </div>

          <div>
            <label className="label" htmlFor="sample-text">
              方式二：直接粘贴正文
            </label>
            <textarea
              id="sample-text"
              className="input mt-1.5 h-[92px] resize-y"
              placeholder="把整本正文粘贴进来（至少几千字，章节标题保持单独一行）"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <div className="mt-2 flex items-center gap-2">
              <input
                className="input w-28"
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                placeholder="题材（可留空）"
                aria-label="题材"
              />
              <button className="btn-primary" disabled={!!busy || text.length < 200} onClick={() => doImport(false)}>
                {busy === "import" && text ? "解析中…" : "导入粘贴内容"}
              </button>
            </div>
          </div>
        </div>
      </section>

      {samples.length === 0 ? (
        <div className="panel mt-5 p-8 text-center text-small text-muted">还没有样书。导入一本之后，这里会显示它的画像与标题样本。</div>
      ) : (
        <div className="mt-5 space-y-4">
          {samples.map((s) => (
            <section key={s.id} className="panel p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="font-ui text-h3 font-semibold">
                    《{s.title}》{s.author ? <span className="ml-2 text-small font-normal text-muted">{s.author}</span> : null}
                  </h3>
                  <p className="mt-1 text-micro text-muted">
                    {s.chapterCount} 章 · {s.charCount.toLocaleString()} 字 · {s.arcs.length} 个副本/卷
                    {s.profile ? ` · 画像 ${s.profileModel ?? "未知模型"} · ${new Date(s.profileAt ?? 0).toLocaleString("zh-CN")}` : " · 画像未提炼"}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button className="btn-secondary btn-sm" disabled={!!busy} onClick={() => doAnalyze(s.id)}>
                    {busy === "analyze" ? "提炼中…" : s.profile ? "重新提炼画像" : "提炼画像"}
                  </button>
                  <button className="btn-ghost btn-sm text-danger" disabled={!!busy} onClick={() => doDelete(s.id)}>
                    删除
                  </button>
                </div>
              </div>

              {s.profile && (
                <div className="mt-4 grid gap-4 lg:grid-cols-2">
                  <div className="space-y-2 text-small">
                    <Line label="切入角度" value={s.profile.angle} />
                    {s.profile.hook && <Line label="一句话卖点" value={s.profile.hook} />}
                    <Line label="视角" value={s.profile.pov} />
                    <Line label="语言" value={s.profile.tone} />
                    <Line label="开篇法" value={s.profile.opening} />
                    <Line
                      label="节奏"
                      value={`每章约 ${s.profile.pacing.chapterChars} 字 · 副本 ${s.profile.pacing.arcChaptersMin}–${s.profile.pacing.arcChaptersMax} 章 · 每 ${s.profile.pacing.payoffEveryChapters} 章一个爽点`}
                    />
                    {s.profile.arcTitleStyle && <Line label="副本命名" value={s.profile.arcTitleStyle} />}
                  </div>
                  <div className="space-y-3 text-small">
                    {s.profile.chapterTitleRules.length > 0 && (
                      <div>
                        <div className="text-micro font-semibold text-muted">章节标题规则</div>
                        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-small text-ink">
                          {s.profile.chapterTitleRules.map((r) => (
                            <li key={r}>{r}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {s.profile.titleExamples.length > 0 && (
                      <div>
                        <div className="text-micro font-semibold text-muted">标题样例（通俗度参考）</div>
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {s.profile.titleExamples.map((t) => (
                            <span key={t} className="rounded-md bg-elevated px-2 py-0.5 text-micro text-ink">
                              {t}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {s.profile.tropes.length > 0 && <Line label="常用爽点" value={s.profile.tropes.join("、")} />}
                    {s.profile.taboos.length > 0 && <Line label="禁止" value={s.profile.taboos.join("；")} />}
                  </div>
                </div>
              )}

              <div className="mt-4 border-t border-line pt-3">
                <div className="text-micro font-semibold text-muted">副本/卷结构（前 12 个）</div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {s.arcs
                    .filter((a) => a.chapters >= 3)
                    .slice(0, 12)
                    .map((a) => (
                      <span key={`${a.name}-${a.from}`} className="rounded-md border border-line px-2 py-0.5 text-micro text-muted">
                        {a.from}–{a.to}《{a.name}》{a.chapters}章
                      </span>
                    ))}
                </div>
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-3">
                <span className="text-micro text-muted">绑定到作品：</span>
                {projects.length === 0 ? (
                  <span className="text-micro text-faint">还没有作品</span>
                ) : (
                  <>
                    <select className="input w-64" value={bindTarget} onChange={(e) => setBindTarget(e.target.value)} aria-label="选择作品">
                      <option value="">选择作品…</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.title}
                        </option>
                      ))}
                    </select>
                    <button
                      className="btn-secondary btn-sm"
                      disabled={!!busy || !bindTarget}
                      onClick={() => doBind(s.id, bindTarget)}
                    >
                      绑定
                    </button>
                    <span className="text-micro text-faint">
                      （新书也可以在「新建作品 → 参考样书」里直接选；绑定后只影响之后生成的内容）
                    </span>
                  </>
                )}
              </div>
            </section>
          ))}
        </div>
      )}
    </main>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <span className="shrink-0 text-micro font-semibold text-muted">{label}</span>
      <span className="text-small text-ink">{value}</span>
    </div>
  );
}
