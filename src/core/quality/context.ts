import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import type { CommercialIntensity } from "../skills/merge.ts";
import type { GateContext } from "./gates.ts";
import { resolveChapterBudget } from "../chapters/budget.ts";
import { verifyContinuity } from "../continuity/verify.ts";

/**
 * 从库里拼出质检上下文。
 * 缺什么就返回 undefined，让对应的门禁自动 skip —— 宁可明确"没数据"，
 * 也不要拿默认值假装通过。
 */
export function buildGateContext(
  projectId: string,
  chapterIdx?: number,
  db: Db = ensureMigrated(),
  opts?: { text?: string },
): GateContext {
  const style = db
    .prepare(`SELECT commercial_intensity FROM style_profile WHERE project_id = ?`)
    .get(projectId) as unknown as { commercial_intensity: string } | undefined;
  const intensity = (style?.commercial_intensity ?? "strong") as CommercialIntensity;

  const ctx: GateContext = { intensity, chapterIdx, projectId };

  const projWords = db
    .prepare(`SELECT chapter_words FROM project WHERE id = ?`)
    .get(projectId) as unknown as { chapter_words: number } | undefined;
  ctx.targetWords =
    chapterIdx != null
      ? resolveChapterBudget(projectId, chapterIdx, db).target
      : Number(projWords?.chapter_words ?? 0) > 0
        ? Number(projWords!.chapter_words)
        : 2300;

  if (chapterIdx != null) {
    const oc = db
      .prepare(
        `SELECT must_hit_json, hook_type, is_finale,
                (SELECT MAX(x.chapter_idx) FROM outline_chapter x
                  WHERE x.project_id = ? AND x.is_finale = 1) AS last_finale_idx
           FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`,
      )
      .get(projectId, projectId, chapterIdx) as unknown as
      | { must_hit_json: string; hook_type: string | null; is_finale: number; last_finale_idx: number | null }
      | undefined;
    if (oc) {
      let mustHit: string[] = [];
      try {
        mustHit = JSON.parse(oc.must_hit_json ?? "[]") as string[];
      } catch {
        mustHit = [];
      }
      ctx.outline = {
        mustHit: Array.isArray(mustHit) ? mustHit : [],
        hookType: oc.hook_type ?? undefined,
        // 只有「全书最后一章」才算收束章：中途的大结局章还是要留一口气把读者带到下一章
        finale: oc.is_finale === 1 && (oc.last_finale_idx == null || oc.last_finale_idx === chapterIdx),
      };
    }
  }

  // 已登记专名：人物 + 设定条目标题
  const names = new Set<string>();
  const chars = db.prepare(`SELECT name FROM character WHERE project_id = ?`).all(projectId) as unknown as {
    name: string;
  }[];
  for (const c of chars) names.add(c.name);
  const entries = db.prepare(`SELECT title FROM setting_entry WHERE project_id = ?`).all(projectId) as unknown as {
    title: string;
  }[];
  for (const e of entries) names.add(e.title);
  if (names.size > 0) ctx.knownNames = [...names];

  // 本章正文：规则层核对专名/视角用。
  // 调用方手里已经有「还没落库的新正文」时必须传进来（opts.text）：
  // 生成中途库里存的是流式半成品，拿来算复读会得出几百段重复的假结论。
  if (chapterIdx != null) {
    const ch = db
      .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapterIdx) as unknown as { content: string } | undefined;
    const source = opts?.text ?? ch?.content;
    if (source) ctx.text = source;

    // 确定性规则自检：数值算术/物品复得/任务重复/别名/倒计时/负数。
    // 规则不可用时保持 undefined，门禁 10 会明确 skip，而不是假装通过。
    try {
      ctx.ruleIssues = verifyContinuity(projectId, db, { from: chapterIdx, to: chapterIdx })
        .filter((i) => i.severity === "error")
        .map((i) => ({ type: i.type, description: i.description }));
    } catch {
      ctx.ruleIssues = undefined;
    }
  }

  // 伏笔并发数：只算「这一章前后真的会收」的，而不是全书所有未回收线索。
  // 旧口径把全书 6 条长线全算进来，导致第 1 章到第 120 章每章都判 warn。
  const fs1 = db
    .prepare(
      `SELECT count(*) AS c FROM foreshadow
        WHERE project_id = ?
          AND status IN ('planted','developing','due_soon','overdue')
          AND (? IS NULL OR status = 'overdue' OR (due_chapter IS NOT NULL AND due_chapter <= ?))`,
    )
    .get(projectId, chapterIdx ?? null, chapterIdx == null ? null : chapterIdx + 5) as unknown as { c: number };
  ctx.openForeshadowCount = fs1.c;

  // 最近 N 章是否有爽点：查节拍表里已兑现的 payoff
  if (chapterIdx != null && chapterIdx > 1) {
    const window = intensity === "strong" ? 2 : intensity === "standard" ? 3 : 0;
    if (window > 0) {
      const row = db
        .prepare(
          `SELECT count(*) AS c FROM story_arc_beat
            WHERE project_id = ? AND beat_type = 'payoff'
              AND from_chapter <= ? AND from_chapter > ?`,
        )
        .get(projectId, chapterIdx, chapterIdx - window) as unknown as { c: number };
      // 黄金三章的节拍在 opening_beat，不在 story_arc_beat；否则第 2、3 章永远判「连续铺垫」
      const ob = db
        .prepare(
          `SELECT count(*) AS c FROM opening_beat
            WHERE project_id = ? AND beat_type = 'payoff'
              AND chapter_idx <= ? AND chapter_idx > ?`,
        )
        .get(projectId, chapterIdx, chapterIdx - window) as unknown as { c: number };
      // 第 4 章之后没有 opening_beat，爽点写在章纲的 must_hit 里（生成时补了「爽点：xxx」）
      const oc = db
        .prepare(
          `SELECT count(*) AS c FROM outline_chapter
            WHERE project_id = ? AND chapter_idx <= ? AND chapter_idx > ?
              AND must_hit_json LIKE '%爽点%'`,
        )
        .get(projectId, chapterIdx, chapterIdx - window) as unknown as { c: number };
      ctx.recentPayoff = row.c > 0 || ob.c > 0 || oc.c > 0;
    }
  }

  return ctx;
}

export function getIntensity(projectId: string, db: Db = ensureMigrated()): CommercialIntensity {
  const style = db
    .prepare(`SELECT commercial_intensity FROM style_profile WHERE project_id = ?`)
    .get(projectId) as unknown as { commercial_intensity: string } | undefined;
  return (style?.commercial_intensity ?? "strong") as CommercialIntensity;
}
