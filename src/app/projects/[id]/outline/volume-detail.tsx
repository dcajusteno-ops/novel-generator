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

export default function VolumeDetail({ detail }: { detail: VolumeDetailData }) {
  const extra = detail.detail;
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-line bg-elevated p-3">
          <div className="text-2xs text-muted">本卷目标</div>
          <p className="mt-1 text-xs leading-relaxed text-ink">{detail.goal || "—"}</p>
        </div>
        <div className="rounded-lg border border-line bg-elevated p-3">
          <div className="text-2xs text-muted">核心冲突</div>
          <p className="mt-1 text-xs leading-relaxed text-ink">{detail.coreConflict || "—"}</p>
        </div>
      </div>

      {extra && (
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="rounded-lg border border-line bg-elevated p-3">
            <div className="text-2xs text-muted">本卷赌注（失败会失去什么）</div>
            <p className="mt-1 text-xs leading-relaxed text-ink">{extra.stakes || "—"}</p>
          </div>
          <div className="rounded-lg border border-line bg-elevated p-3">
            <div className="text-2xs text-muted">力量 / 身份 / 资源变化</div>
            <p className="mt-1 text-xs leading-relaxed text-ink">{extra.powerChange || "—"}</p>
          </div>
        </div>
      )}

      <div className="rounded-lg border border-line bg-elevated p-3">
        <div className="text-2xs text-muted">关键节拍</div>
        {detail.beats.length === 0 ? (
          <p className="mt-1 text-xs text-muted/60">旧版卷纲没有节拍数据，重新生成后会补全。</p>
        ) : (
          <ol className="mt-2 space-y-2">
            {detail.beats.map((b, i) => (
              <li key={`${b.title}-${i}`} className="flex gap-2.5">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-2xs text-primary">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="text-xs text-ink">{b.title || `节拍 ${i + 1}`}</span>
                    {b.chapterHint ? (
                      <span className="text-2xs text-muted/60">约第 {b.chapterHint} 章</span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-2xs leading-relaxed text-muted">{b.summary || "—"}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>

      {extra && (
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="rounded-lg border border-line bg-elevated p-3">
            <div className="text-2xs text-muted">关系变化</div>
            {extra.relationshipChanges.length === 0 ? (
              <p className="mt-1 text-2xs text-muted/60">未列出</p>
            ) : (
              <div className="mt-1.5 space-y-1">
                {extra.relationshipChanges.map((r, i) => (
                  <div key={`${r.characters.join("-")}-${i}`} className="text-2xs leading-relaxed text-muted">
                    <span className="text-ink">{r.characters.join(" × ")}</span>：{r.change}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="rounded-lg border border-line bg-elevated p-3">
            <div className="text-2xs text-muted">支线推进</div>
            {extra.subplotThreads.length === 0 ? (
              <p className="mt-1 text-2xs text-muted/60">本卷没有单独推进支线</p>
            ) : (
              <div className="mt-1.5 space-y-1">
                {extra.subplotThreads.map((s, i) => (
                  <div key={`${s.name}-${i}`} className="flex items-baseline gap-2 text-2xs">
                    <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary/80">
                      {ACTION_LABEL[s.action] ?? s.action}
                    </span>
                    <span className="truncate text-muted">
                      {s.name}
                      {s.note ? `：${s.note}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="rounded-lg border border-accent/30 bg-accent/5 p-3">
        <div className="text-2xs text-accent/80">卷末高潮与代价</div>
        <p className="mt-1 text-xs leading-relaxed text-ink">{detail.climax || "—"}</p>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-line bg-elevated p-3">
          <div className="text-2xs text-muted">压力升级</div>
          <p className="mt-1 text-xs leading-relaxed text-ink">{detail.escalation || "—"}</p>
        </div>
        <div className="rounded-lg border border-line bg-elevated p-3">
          <div className="text-2xs text-muted">卷末状态</div>
          <p className="mt-1 text-xs leading-relaxed text-ink">{detail.endingState || "—"}</p>
        </div>
      </div>

      {extra && (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-lg border border-line bg-elevated p-3">
              <div className="text-2xs text-muted">本卷新设定</div>
              {extra.newSettings.length === 0 ? (
                <p className="mt-1 text-2xs text-muted/60">没有新增设定</p>
              ) : (
                <div className="mt-1.5 space-y-1">
                  {extra.newSettings.map((s, i) => (
                    <div key={`${s.name}-${i}`} className="text-2xs leading-relaxed text-muted">
                      <span className="text-ink">{s.name}</span>（{s.type}）：{s.constraint}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="rounded-lg border border-line bg-elevated p-3">
              <div className="text-2xs text-muted">节奏计划</div>
              <p className="mt-1 text-xs leading-relaxed text-ink">{extra.pacingPlan || "—"}</p>
            </div>
          </div>

          {extra.mustNotHappen.length > 0 && (
            <div className="rounded-lg border border-warn/40 bg-warn/10 p-3">
              <div className="text-2xs text-warn/90">本卷禁忌</div>
              <p className="mt-1 text-xs leading-relaxed text-warn">{extra.mustNotHappen.join("；")}</p>
            </div>
          )}

          <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
            <div className="text-2xs text-primary/80">交接下一卷</div>
            <p className="mt-1 text-xs leading-relaxed text-ink">{extra.handoffToNext || "—"}</p>
          </div>
        </>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-line bg-elevated p-3">
          <div className="text-2xs text-muted">本卷人物</div>
          {detail.cast.length === 0 ? (
            <p className="mt-1 text-2xs text-muted/60">未列出</p>
          ) : (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {detail.cast.map((c) => (
                <span key={c} className="rounded bg-[#2a2130] px-1.5 py-0.5 text-2xs text-muted">
                  {c}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="rounded-lg border border-line bg-elevated p-3">
          <div className="text-2xs text-muted">伏笔操作</div>
          {detail.foreshadowOps.length === 0 ? (
            <p className="mt-1 text-2xs text-muted/60">本卷没有单独安排伏笔操作</p>
          ) : (
            <div className="mt-1.5 space-y-1">
              {detail.foreshadowOps.map((f, i) => (
                <div key={`${f.key}-${i}`} className="flex items-baseline gap-2 text-2xs">
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary/80">
                    {ACTION_LABEL[f.action] ?? f.action}
                  </span>
                  <span className="truncate text-muted">{f.key}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
