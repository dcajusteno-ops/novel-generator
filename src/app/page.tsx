import Link from "next/link";
import DeleteProjectButton from "./DeleteProjectButton";
import { ensureMigrated } from "@/core/db/migrate";
import { listProjects, type ProjectRow } from "@/core/db/repos/project";
import { getCoverMeta } from "@/core/cover/cover";
import { getLlmConfig } from "@/core/config/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PHASE_META: Record<string, { label: string; cls: string }> = {
  setup: { label: "立项中", cls: "border-warn/40 text-warn" },
  overview: { label: "总览", cls: "border-[#8fb8e0]/40 text-[#8fb8e0]" },
  opening: { label: "开篇", cls: "border-accent/40 text-accent" },
  spine: { label: "骨架", cls: "border-primary/40 text-primary" },
  body: { label: "正文", cls: "border-ok/40 text-ok" },
};

const COVERS = [
  "from-primary/40 via-[#3a2448] to-accent/15",
  "from-[#5b7fb5]/40 via-[#243044] to-primary/15",
  "from-accent/30 via-[#3a2d1e] to-primary/15",
  "from-[#7a5aa8]/40 via-[#2a2036] to-[#b06a6a]/15",
];

function fmt(n: number): string {
  return n.toLocaleString("zh-CN");
}

function relTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

function projectHref(p: ProjectRow): string {
  if (p.phase === "setup") return `/projects/new?id=${p.id}`;
  if (p.phase === "overview") return `/projects/${p.id}/overview`;
  return `/projects/${p.id}`;
}

function Chevron() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Feather() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M20 4c-4.5 0-8.5 2-11 5.5C7 12 6 15 5 19l-1 1 1-1c4-1 7-2 9.5-4C18 12.5 20 8.5 20 4Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M5 19 14 10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export default function HomePage() {
  const db = ensureMigrated();
  const projects = listProjects(db);
  const cfg = getLlmConfig(db);

  const statRows = db
    .prepare(
      `SELECT project_id,
              COALESCE(SUM(word_count), 0) AS words,
              COALESCE(SUM(CASE WHEN word_count > 300 THEN 1 ELSE 0 END), 0) AS chapters,
              MAX(updated_at) AS updated_at
         FROM chapter
        GROUP BY project_id`,
    )
    .all() as unknown as { project_id: string; words: number; chapters: number; updated_at: number | null }[];
  const stats = new Map(statRows.map((r) => [r.project_id, r]));

  const outlineRows = db
    .prepare(`SELECT project_id, count(*) AS c FROM outline_chapter GROUP BY project_id`)
    .all() as unknown as { project_id: string; c: number }[];
  const outlines = new Map(outlineRows.map((r) => [r.project_id, r.c]));

  const taskRows = db
    .prepare(
      `SELECT project_id, stage, progress_json FROM generation_task
        WHERE status IN ('queued','running') ORDER BY created_at DESC`,
    )
    .all() as unknown as { project_id: string; stage: string; progress_json: string | null }[];
  const tasks = new Map<string, { stage: string; message: string }>();
  for (const t of taskRows) {
    if (tasks.has(t.project_id)) continue;
    let message = "生成中";
    try {
      const p = t.progress_json ? (JSON.parse(t.progress_json) as { message?: string }) : {};
      if (p.message) message = p.message;
    } catch {
      /* ignore */
    }
    tasks.set(t.project_id, { stage: t.stage, message });
  }

  const totalWords = [...stats.values()].reduce((sum, s) => sum + s.words, 0);
  const writingCount = projects.filter((p) => p.status === "writing").length;
  const featured = projects.find((p) => p.phase !== "setup") ?? projects[0] ?? null;
  const covers = new Map(projects.map((p) => [p.id, getCoverMeta(p.id)]));
  const featuredStats = featured ? stats.get(featured.id) : undefined;
  const featuredCover = featured ? covers.get(featured.id) : undefined;
  const featuredPct = featured
    ? Math.min(100, Math.round(((featuredStats?.words ?? 0) / (featured.target_chapters * featured.chapter_words)) * 100))
    : 0;

  return (
    <main className="relative min-h-screen overflow-hidden">
      {/* 氛围层：轻微的书页暖光，不做霓虹 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[520px]"
        style={{
          background:
            "radial-gradient(900px 420px at 18% -10%, rgba(164,121,195,0.16), transparent 70%), radial-gradient(700px 360px at 88% 0%, rgba(217,162,83,0.10), transparent 72%)",
        }}
      />

      <div className="relative mx-auto max-w-6xl px-6 pb-16 pt-8">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/" className="group flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-primary/35 bg-primary/12 font-ui text-sm font-semibold text-primary-ink">
              N
            </span>
            <span>
              <span className="block font-ui text-sm font-medium tracking-wide text-ink">长篇生成器</span>
              <span className="block text-[10px] uppercase tracking-[0.2em] text-muted/60">Novel Generator</span>
            </span>
          </Link>
          <div className="flex items-center gap-2">
            <span
              className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs sm:inline-flex ${
                cfg ? "border-ok/35 text-ok" : "border-warn/35 text-warn"
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${cfg ? "bg-ok" : "bg-warn"}`} />
              {cfg ? "模型已连接" : "模型未配置"}
            </span>
            <Link href="/quick" className="btn-quiet text-2xs">
              一键开书
            </Link>
            <Link href="/knowledge" className="btn-quiet text-2xs">
              写作知识库
            </Link>
            <Link href="/settings" className="btn-quiet text-2xs">
              设置
            </Link>
            <Link href="/projects/new" className="btn-primary text-2xs">
              + 新建立项
            </Link>
          </div>
        </header>

        <section className="mt-12 grid gap-8 lg:grid-cols-[1.25fr_0.75fr] lg:items-end">
          <div>
            <div className="flex items-center gap-2 text-2xs uppercase tracking-[0.22em] text-primary/80">
              <Feather />
              YOUR WRITING DESK
            </div>
            <h1 className="mt-3 max-w-xl font-prose text-[34px] leading-[1.35] text-ink sm:text-[40px]">
              把一本书，
              <br />
              写成一条不断向前的线。
            </h1>
            <p className="mt-4 max-w-lg text-sm leading-relaxed text-muted">
              从立项、总览、黄金三章到全书大纲与正文，所有设定都在同一张工作台上。
              你负责判断，模型负责把字写下来。
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-2">
              <Link href="/projects/new" className="btn-primary gap-1.5">
                开始一本新书
                <Chevron />
              </Link>
              <Link href="/quick" className="btn-ghost gap-1.5">
                一键开书（不用管流程）
                <Chevron />
              </Link>
              {featured && (
                <Link href={projectHref(featured)} className="btn-ghost gap-1.5">
                  回到《{featured.title}》
                  <Chevron />
                </Link>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            {[
              { label: "作品", value: fmt(projects.length), unit: "本" },
              { label: "累计字数", value: fmt(totalWords), unit: "字" },
              { label: "正在写", value: fmt(writingCount), unit: "本" },
              { label: "进行中任务", value: fmt(tasks.size), unit: "个" },
            ].map((s) => (
              <div key={s.label} className="card px-4 py-3.5">
                <div className="text-2xs text-muted">{s.label}</div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="font-ui text-xl text-ink">{s.value}</span>
                  <span className="text-2xs text-muted/60">{s.unit}</span>
                </div>
              </div>
            ))}
          </div>
        </section>

        {!cfg && (
          <div className="mt-8 flex flex-wrap items-center justify-between gap-2 rounded-xl2 border border-warn/35 bg-warn/8 px-4 py-3">
            <div className="text-xs text-warn">
              还没有配置模型，生成会失败。填入任意 OpenAI 兼容接口即可。
            </div>
            <Link href="/settings" className="btn-ghost text-2xs">
              去配置 →
            </Link>
          </div>
        )}

        {featured && (
          <section className="mt-10">
            <div className="mb-2 flex items-baseline justify-between">
              <h2 className="text-2xs uppercase tracking-[0.18em] text-muted/60">继续写作</h2>
              <span className="text-2xs text-muted/45">最近更新 {relTime(featured.updated_at)}</span>
            </div>
            <div className="relative overflow-hidden rounded-xl2 border border-primary/30 bg-gradient-to-br from-primary/10 via-surface to-surface p-5">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -right-16 -top-20 h-56 w-56 rounded-full bg-primary/15 blur-3xl"
              />
              <div className="relative flex flex-col gap-5 md:flex-row md:items-center">
                {featuredCover?.exists && (
                  <div className="relative h-[104px] w-[70px] shrink-0 overflow-hidden rounded-md border border-line shadow-card md:h-[128px] md:w-[86px]">
                    <img
                      src={`/api/projects/${featured.id}/cover?v=${featuredCover.version}`}
                      alt={`${featured.title} 封面`}
                      className="h-full w-full object-cover"
                    />
                    {/* 免费生图接口会在右下角带小水印，用封面底栏遮住 */}
                    <div className="absolute inset-x-0 bottom-0 h-2.5 bg-[#18121C]" />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] ${PHASE_META[featured.phase]?.cls ?? ""}`}>
                      {PHASE_META[featured.phase]?.label ?? featured.phase}
                    </span>
                    <span className="text-2xs text-muted/60">
                      {[featured.channel, featured.genre].filter(Boolean).join(" · ") || "未选题材"}
                    </span>
                    {tasks.get(featured.id) && (
                      <span className="flex items-center gap-1 text-2xs text-primary">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />
                        {tasks.get(featured.id)!.message}
                      </span>
                    )}
                  </div>
                  <h3 className="mt-2 font-prose text-2xl text-ink">{featured.title}</h3>
                  <div className="mt-3 flex flex-wrap items-baseline gap-x-5 gap-y-1 text-2xs text-muted">
                    <span>
                      全书 <span className="text-sm text-ink">{fmt(featuredStats?.words ?? 0)}</span> 字
                    </span>
                    <span>
                      正文 <span className="text-sm text-ink">{featuredStats?.chapters ?? 0}</span> /{" "}
                      {featured.target_chapters} 章
                    </span>
                    <span>
                      章纲 <span className="text-ink">{outlines.get(featured.id) ?? 0}</span> 章
                    </span>
                  </div>
                  <div className="mt-3 h-1.5 max-w-xl overflow-hidden rounded-full bg-elevated">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${featuredPct}%` }} />
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Link href={`/projects/${featured.id}`} className="btn-primary gap-1.5">
                    进入工作台
                    <Chevron />
                  </Link>
                </div>
              </div>
            </div>
          </section>
        )}

        <section className="mt-10">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="text-2xs uppercase tracking-[0.18em] text-muted/60">作品库</h2>
            <span className="text-2xs text-muted/45">{projects.length} 本</span>
          </div>

          {projects.length === 0 ? (
            <div className="rounded-xl2 border border-line bg-surface px-6 py-16 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-primary/30 bg-primary/10 text-primary">
                <Feather />
              </div>
              <p className="mt-4 font-prose text-lg text-ink">书架上还是空的</p>
              <p className="mt-1 text-xs text-muted">
                立一个项目：选频道、题材、主角、金手指，先生成 13 块总览，再写黄金三章。
              </p>
              <Link href="/projects/new" className="btn-primary mt-5 text-2xs">
                开始立项 →
              </Link>
              <div className="mx-auto mt-8 grid max-w-xl gap-2 text-left sm:grid-cols-3">
                {[
                  ["01", "立项", "频道 · 题材 · 主角"],
                  ["02", "设定", "13 块总览与契约"],
                  ["03", "写作", "章纲 · 正文 · 质检"],
                ].map(([n, t, d]) => (
                  <div key={n} className="rounded-lg border border-line bg-elevated px-3 py-2.5">
                    <div className="text-[10px] text-primary/70">{n}</div>
                    <div className="mt-0.5 text-xs text-ink">{t}</div>
                    <div className="mt-0.5 text-[10px] text-muted/60">{d}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {projects.map((p, i) => {
                const s = stats.get(p.id);
                const words = s?.words ?? 0;
                const targetWords = p.target_chapters * p.chapter_words;
                const pct = Math.min(100, Math.round((words / Math.max(1, targetWords)) * 100));
                const task = tasks.get(p.id);
                const meta = PHASE_META[p.phase] ?? PHASE_META.setup;
                const cover = covers.get(p.id);
                return (
                  <article
                    key={p.id}
                    className="group flex flex-col overflow-hidden rounded-xl2 border border-line bg-surface shadow-card transition-colors hover:border-primary/55"
                  >
                    <Link href={projectHref(p)} className="block flex-1 p-4">
                      <div className="flex items-start gap-3">
                        <div
                          className={`relative flex h-[74px] w-[54px] shrink-0 items-center justify-center overflow-hidden rounded-md border border-line bg-gradient-to-br ${COVERS[i % COVERS.length]}`}
                        >
                          {cover?.exists ? (
                            <>
                              <img
                                src={`/api/projects/${p.id}/cover?v=${cover.version}`}
                                alt={`${p.title} 封面`}
                                className="h-full w-full object-cover"
                              />
                              <div className="absolute inset-x-0 bottom-0 h-2 bg-[#18121C]/95" />
                            </>
                          ) : (
                            <span className="font-prose text-xl text-ink/90">{p.title.slice(0, 1)}</span>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <h3 className="line-clamp-2 font-ui text-sm font-medium leading-snug text-ink">{p.title}</h3>
                            <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] ${meta.cls}`}>
                              {meta.label}
                            </span>
                          </div>
                          <div className="mt-1 truncate text-2xs text-muted">
                            {[p.channel, p.genre].filter(Boolean).join(" · ") || "未选题材"}
                          </div>
                          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-0.5 text-2xs text-muted">
                            <span>
                              <span className="text-ink">{fmt(words)}</span> 字
                            </span>
                            <span>
                              正文 <span className="text-ink">{s?.chapters ?? 0}</span>/{p.target_chapters}
                            </span>
                            <span>
                              章纲 <span className="text-ink">{outlines.get(p.id) ?? 0}</span>
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="mt-3 h-1 overflow-hidden rounded-full bg-elevated">
                        <div
                          className="h-full rounded-full bg-primary/80 transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10px] text-muted/50">
                        <span>完成 {pct}%</span>
                        <span>目标 {fmt(targetWords)} 字</span>
                      </div>
                    </Link>

                    <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-2">
                      <span className="min-w-0 truncate text-[10px] text-muted/45">
                        {task ? (
                          <span className="flex items-center gap-1 text-primary">
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />
                            {task.message}
                          </span>
                        ) : (
                          `更新于 ${relTime(p.updated_at)}`
                        )}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Link href={projectHref(p)} className="text-2xs text-primary hover:underline">
                          打开 →
                        </Link>
                        <DeleteProjectButton id={p.id} title={p.title} />
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <footer className="mt-12 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4 text-2xs text-muted/40">
          <span>数据全本地 · node:sqlite</span>
          <span>{cfg ? "模型已配置" : "模型未配置"}</span>
        </footer>
      </div>
    </main>
  );
}
