import type { ReactNode } from "react";

export interface VolumeDetailExtra {
  stakes: string;
  subplotThreads: { name: string; action: "plant" | "advance" | "payoff" | string; note?: string }[];
  relationshipChanges: { characters: string[]; change: string }[];
  powerChange: string;
  newSettings: { name: string; type: string; constraint: string }[];
  pacingPlan: string;
  mustNotHappen: string[];
  handoffToNext: string;
}

export interface VolumeDetailData {
  volumeIdx: number;
  goal: string;
  coreConflict: string;
  beats: { title: string; summary: string; chapterHint?: number }[];
  climax: string;
  escalation: string;
  cast: string[];
  foreshadowOps: { key: string; action: "plant" | "advance" | "payoff" | string }[];
  endingState: string;
  detail?: VolumeDetailExtra | null;
  status: string;
  generatedAt?: number | null;
}

const ACTION_LABEL: Record<string, string> = {
  plant: "埋设",
  advance: "推进",
  payoff: "回收",
};

/** 卷纲里的单个文本块：surface2 内嵌块，不再叠 .panel 边框 */
function Field({ label, children, accent = false }: { label: string; children: ReactNode; accent?: boolean }) {
  return (
    <div className={accent ? "inset border-accent/30 bg-accent/5 p-4" : "inset p-4"}>
      <div className={accent ? "text-2xs text-accent" : "text-2xs text-faint"}>{label}</div>
      <p className="mt-1.5 text-small leading-relaxed text-ink">{children}</p>
    </div>
  );
}

function GroupHead({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="section-head">
      <h3 className="section-title">{title}</h3>
      {hint ? <span className="section-hint">{hint}</span> : null}
    </div>
  );
}

export default function VolumeDetail({ detail }: { detail: VolumeDetailData }) {
  const extra = detail.detail;
  return (
    <div className="space-y-6">
      {/* 目标 / 冲突 */}
      <section>
        <GroupHead title="本卷目标与冲突" />
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="本卷目标">{detail.goal || "—"}</Field>
          <Field label="核心冲突">{detail.coreConflict || "—"}</Field>
        </div>
      </section>

      {/* 赌注 / 力量变化 */}
      {extra && (
        <section>
          <GroupHead title="本卷变化" />
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="本卷赌注（失败会失去什么）">{extra.stakes || "—"}</Field>
            <Field label="力量 / 身份 / 资源变化">{extra.powerChange || "—"}</Field>
          </div>
        </section>
      )}

      {/* 关键节拍 */}
      <section>
        <GroupHead title="关键节拍" hint={detail.beats.length > 0 ? `共 ${detail.beats.length} 个` : undefined} />
        {detail.beats.length === 0 ? (
          <div className="inset px-4 py-3 text-small text-faint">旧版卷纲没有节拍数据，重新生成后会补全。</div>
        ) : (
          <ol className="grid gap-4 md:grid-cols-2">
            {detail.beats.map((b, i) => (
              <li key={`${b.title}-${i}`} className="inset flex gap-3 p-4">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-2xs font-medium tabular-nums text-primary">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="text-small font-medium text-ink">{b.title || `节拍 ${i + 1}`}</span>
                    {b.chapterHint ? (
                      <span className="text-2xs tabular-nums text-faint">约第 {b.chapterHint} 章</span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-micro leading-relaxed text-muted">{b.summary || "—"}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      {/* 关系变化 / 支线推进 */}
      {extra && (
        <section>
          <GroupHead title="关系与支线" />
          <div className="grid gap-4 md:grid-cols-2">
            <div className="inset p-4">
              <div className="text-2xs text-faint">关系变化</div>
              {extra.relationshipChanges.length === 0 ? (
                <p className="mt-1.5 text-small text-faint">未列出</p>
              ) : (
                <ul className="mt-2 space-y-1.5">
                  {extra.relationshipChanges.map((r, i) => (
                    <li key={`${r.characters.join("-")}-${i}`} className="text-micro leading-relaxed text-muted">
                      <span className="text-ink">{r.characters.join(" × ")}</span>：{r.change}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="inset p-4">
              <div className="text-2xs text-faint">支线推进</div>
              {extra.subplotThreads.length === 0 ? (
                <p className="mt-1.5 text-small text-faint">本卷没有单独推进支线</p>
              ) : (
                <ul className="mt-2 space-y-1.5">
                  {extra.subplotThreads.map((s, i) => (
                    <li key={`${s.name}-${i}`} className="flex items-baseline gap-2 text-micro">
                      <span className="badge-primary shrink-0">{ACTION_LABEL[s.action] ?? s.action}</span>
                      <span className="min-w-0 text-muted">
                        {s.name}
                        {s.note ? `：${s.note}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      )}

      {/* 卷末高潮 */}
      <Field label="卷末高潮与代价" accent>
        {detail.climax || "—"}
      </Field>

      {/* 压力升级 / 卷末状态 */}
      <section>
        <GroupHead title="收束" />
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="压力升级">{detail.escalation || "—"}</Field>
          <Field label="卷末状态">{detail.endingState || "—"}</Field>
        </div>
      </section>

      {extra && (
        <>
          <section>
            <GroupHead title="设定与节奏" />
            <div className="grid gap-4 md:grid-cols-2">
              <div className="inset p-4">
                <div className="text-2xs text-faint">本卷新设定</div>
                {extra.newSettings.length === 0 ? (
                  <p className="mt-1.5 text-small text-faint">没有新增设定</p>
                ) : (
                  <ul className="mt-2 space-y-1.5">
                    {extra.newSettings.map((s, i) => (
                      <li key={`${s.name}-${i}`} className="text-micro leading-relaxed text-muted">
                        <span className="text-ink">{s.name}</span>（{s.type}）：{s.constraint}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <Field label="节奏计划">{extra.pacingPlan || "—"}</Field>
            </div>
          </section>

          {extra.mustNotHappen.length > 0 && (
            <div className="rounded-lg border border-warn/40 bg-warn/10 px-4 py-3">
              <div className="text-2xs text-warn">本卷禁忌</div>
              <p className="mt-1 text-small leading-relaxed text-warn">{extra.mustNotHappen.join("；")}</p>
            </div>
          )}

          <div className="rounded-lg border border-primary/30 bg-primary/5 px-4 py-3">
            <div className="text-2xs text-primary">交接下一卷</div>
            <p className="mt-1 text-small leading-relaxed text-ink">{extra.handoffToNext || "—"}</p>
          </div>
        </>
      )}

      {/* 人物 / 伏笔 */}
      <section>
        <GroupHead title="人物与伏笔" />
        <div className="grid gap-4 md:grid-cols-2">
          <div className="inset p-4">
            <div className="text-2xs text-faint">本卷人物</div>
            {detail.cast.length === 0 ? (
              <p className="mt-1.5 text-small text-faint">未列出</p>
            ) : (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {detail.cast.map((c) => (
                  <span key={c} className="chip">
                    {c}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="inset p-4">
            <div className="text-2xs text-faint">伏笔操作</div>
            {detail.foreshadowOps.length === 0 ? (
              <p className="mt-1.5 text-small text-faint">本卷没有单独安排伏笔操作</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {detail.foreshadowOps.map((f, i) => (
                  <li key={`${f.key}-${i}`} className="flex items-baseline gap-2 text-micro">
                    <span className="badge-primary shrink-0">{ACTION_LABEL[f.action] ?? f.action}</span>
                    <span className="min-w-0 truncate text-muted">{f.key}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
