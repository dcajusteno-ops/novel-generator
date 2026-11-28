import Link from "next/link";
import DeleteProjectButton from "./DeleteProjectButton";
import { ensureMigrated } from "@/core/db/migrate";
import { listProjects, type ProjectRow } from "@/core/db/repos/project";
import { getCoverMeta } from "@/core/cover/cover";
import { getLlmConfig } from "@/core/config/store";
import { EmptyState, ProgressBar, SectionHead, Stat } from "@/components/ui/primitives";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PHASE_META: Record<string, { label: string; cls: string }> = {
  setup: { label: "立项中", cls: "badge-warn" },
  overview: { label: "总览", cls: "badge-muted" },
  opening: { label: "开篇", cls: "badge-warn" },
  spine: { label: "骨架", cls: "badge-primary" },
  body: { label: "正文", cls: "badge-ok" },
};

const COVERS = [
  "from-primary/35 via-[#33254A] to-accent/15",
  "from-[#5b7fb5]/35 via-[#243044] to-primary/15",
  "from-accent/30 via-[#3A2D1E] to-primary/10",
  "from-[#7a5aa8]/35 via-[#2A2036] to-[#b06a6a]/15",
];

function fmt(n: number): string {
  return n.toLocaleString("zh-CN");
}

function wan(n: number): string {
  return n >= 10000 ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万` : fmt(n);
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
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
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
    <main className="relative">
      {/* 氛围层：书页暖光，克制 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[420px]"
        style={{
          background:
            "radial-gradient(760px 360px at 14% -12%, rgba(168,134,232,0.13), transparent 70%), radial-gradient(620px 320px at 88% -6%, rgba(217,162,83,0.08), transparent 72%)",
        }}
      />

      <div className="page relative">
        {/* ---------- 顶部：一句话定位 + 四个数字 ---------- */}
        <section className="grid gap-8 pb-2 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-end">
          <div>
            <div className="kicker text-primary/80">
              <Feather />
              Your writing desk
            </div>
            <h1 className="mt-2 max-w-2xl font-prose text-[30px] font-normal leading-[1.35] text-ink sm:text-[36px]">
              把一本书，
              <br />
              写成一条不断向前的线。
            </h1>
            <p className="mt-4 max-w-xl text-body text-muted">
              从立项、总览、黄金三章到全书大纲与正文，所有设定都在同一张工作台上。你负责判断，模型负责把字写下来。
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-2">
              <Link href="/projects/new" className="btn-primary gap-1.5">
                开始一本新书
                <Chevron />
              </Link>
              <Link href="/quick" className="btn-secondary">
                一键开书
              </Link>
              {featured && (
                <Link href={projectHref(featured)} className="btn-quiet">
                  继续《{featured.title}》
                </Link>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <Stat label="作品" value={projects.length} unit="本" />
            <Stat label="累计字数" value={wan(totalWords)} unit="字" />
            <Stat label="正在写" value={writingCount} unit="本" />
            <Stat label="进行中任务" value={tasks.size} unit="个" />
          </div>
        </section>

        {!cfg && (
          <div className="mt-8 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn/[0.07] px-4 py-3">
            <div className="text-small text-warn">还没有配置模型，生成会失败。填入任意 OpenAI 兼容接口即可。</div>
            <Link href="/settings" className="btn-secondary btn-sm">
              去配置 →
            </Link>
          </div>
        )}

        {/* ---------- 继续写作 ---------- */}
        {featured && (
          <section className="mt-10">
            <SectionHead
              title="继续写作"
              hint={`最近更新 ${relTime(featured.updated_at)}`}
            />
            <div className="panel relative overflow-hidden">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -right-20 -top-24 h-56 w-56 rounded-full bg-primary/10 blur-3xl"
              />
              <div className="relative flex flex-col gap-5 p-5 md:flex-row md:items-center lg:p-6">
                <div className="relative h-[120px] w-[84px] shrink-0 overflow-hidden rounded-lg border border-lineStrong bg-surface2">
                  {featuredCover?.exists ? (
                    <>
                      <img
                        src={`/api/projects/${featured.id}/cover?v=${featuredCover.version}`}
                        alt={`${featured.title} 封面`}
                        className="h-full w-full object-cover"
                      />
                      {/* 免费生图接口会在右下角带小水印，用底栏遮住 */}
                      <div className="absolute inset-x-0 bottom-0 h-2.5 bg-bg" />
                    </>
                  ) : (
                    <div
                      className={`flex h-full w-full items-center justify-center bg-gradient-to-br ${
                        COVERS[projects.findIndex((p) => p.id === featured.id) % COVERS.length]
                      } font-prose text-xl text-ink/90`}
                    >
                      {featured.title.slice(0, 1)}
                    </div>
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={PHASE_META[featured.phase]?.cls ?? "badge-muted"}>
                      {PHASE_META[featured.phase]?.label ?? featured.phase}
                    </span>
                    <span className="text-micro text-faint">
                      {[featured.channel, featured.genre].filter(Boolean).join(" · ") || "未选题材"}
                    </span>
                    {tasks.get(featured.id) && (
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-2xs font-medium text-accent">
                        <span className="dot animate-pulse bg-accent" />
                        {tasks.get(featured.id)!.message}
                      </span>
                    )}
                  </div>
                  <h3 className="mt-2 font-prose text-[22px] leading-snug text-ink">{featured.title}</h3>
                  <div className="mt-3 flex flex-wrap items-baseline gap-x-6 gap-y-1.5">
                    <span className="text-micro text-faint">
                      全书 <span className="text-h3 font-semibold text-ink">{fmt(featuredStats?.words ?? 0)}</span> 字
                    </span>
                    <span className="text-micro text-faint">
                      正文{" "}
                      <span className="text-h3 font-semibold text-ink">{featuredStats?.chapters ?? 0}</span> /{" "}
                      {featured.target_chapters} 章
                    </span>
                    <span className="text-micro text-faint">
                      章纲 <span className="text-h3 font-semibold text-ink">{outlines.get(featured.id) ?? 0}</span> 章
                    </span>
                  </div>
                  <div className="mt-3 max-w-xl">
                    <ProgressBar value={featuredPct} />
                    <div className="mt-1.5 flex items-center justify-between text-2xs text-faint">
                      <span>完成 {featuredPct}%</span>
                      <span>目标 {(featured.target_chapters * featured.chapter_words).toLocaleString("zh-CN")} 字</span>
                    </div>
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

        {/* ---------- 作品库 ---------- */}
        <section className="mt-10">
          <SectionHead
            title="作品库"
            hint={projects.length ? `${projects.length} 本` : undefined}
            actions={
              <Link href="/projects/new" className="btn-quiet btn-sm">
                + 新建
              </Link>
            }
          />

          {projects.length === 0 ? (
            <EmptyState
              icon={<Feather />}
              title="书架上还是空的"
              desc="立一个项目：选频道、题材、主角、金手指，先生成 13 块总览，再写黄金三章。"
              action={
                <Link href="/projects/new" className="btn-primary btn-sm">
                  开始立项 →
                </Link>
              }
            />
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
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
                    className="panel group flex flex-col overflow-hidden transition-colors hover:border-lineStrong"
                  >
                    <Link href={projectHref(p)} className="block flex-1 p-4">
                      <div className="flex items-start gap-3.5">
                        <div
                          className={`relative flex h-[76px] w-[56px] shrink-0 items-center justify-center overflow-hidden rounded-md border border-lineStrong bg-gradient-to-br ${
                            COVERS[i % COVERS.length]
                          }`}
                        >
                          {cover?.exists ? (
                            <>
                              <img
                                src={`/api/projects/${p.id}/cover?v=${cover.version}`}
                                alt={`${p.title} 封面`}
                                className="h-full w-full object-cover"
                              />
                              <div className="absolute inset-x-0 bottom-0 h-2 bg-bg/95" />
                            </>
                          ) : (
                            <span className="font-prose text-xl text-ink/90">{p.title.slice(0, 1)}</span>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <h3 className="line-clamp-2 text-h3 font-semibold leading-snug text-ink">{p.title}</h3>
                            <span className={`${meta.cls} shrink-0`}>{meta.label}</span>
                          </div>
                          <p className="mt-1 truncate text-micro text-faint">
                            {[p.channel, p.genre].filter(Boolean).join(" · ") || "未选题材"}
                          </p>
                          <div className="mt-2.5 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-micro text-muted">
                            <span>
                              <span className="font-medium tabular-nums text-ink">{fmt(words)}</span> 字
                            </span>
                            <span>
                              正文 <span className="tabular-nums text-ink">{s?.chapters ?? 0}</span>
                              <span className="text-faint">/{p.target_chapters}</span>
                            </span>
                            <span>
                              章纲 <span className="tabular-nums text-ink">{outlines.get(p.id) ?? 0}</span>
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="mt-3.5">
                        <ProgressBar value={pct} />
                        <div className="mt-1.5 flex items-center justify-between text-2xs text-faint">
                          <span>完成 {pct}%</span>
                          <span>目标 {wan(targetWords)} 字</span>
                        </div>
                      </div>
                    </Link>

                    <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-2.5">
                      <span className="min-w-0 truncate text-2xs text-faint">
                        {task ? (
                          <span className="flex items-center gap-1.5 text-accent">
                            <span className="dot animate-pulse bg-accent" />
                            {task.message}
                          </span>
                        ) : (
                          `更新于 ${relTime(p.updated_at)}`
                        )}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        <Link href={projectHref(p)} className="text-micro text-primary hover:underline">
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

        <footer className="mt-14 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4 text-2xs text-faint">
          <span>数据全本地 · node:sqlite</span>
          <span>{cfg ? "模型已配置" : "模型未配置"}</span>
        </footer>
      </div>
    </main>
  );
}
