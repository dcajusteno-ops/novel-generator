import type { Db } from "../db/driver.ts";
import { computeMetrics } from "../quality/metrics.ts";
import { buildGateContext } from "../quality/context.ts";
import { evaluateGates, missingMustHits } from "../quality/gates.ts";
import { verifyContinuity } from "../continuity/verify.ts";
import { getSettleResult } from "./settle.ts";

/**
 * 「上一版没做到的事」。
 *
 * 重新生成一章时，右侧面板上摆着的失败项（门禁没过、章纲必达点没落地、规则自检报冲突、
 * 章末结算有偏差）如果不带进 prompt，模型只会照原样再写一遍，同样的坑再踩一次。
 * 这里把它们整理成一组可以直接写进要求的条目。
 */
export interface ChapterMiss {
  /** 归类：章纲必达点 / 质量门禁 / 规则自检 / 章末结算 */
  source: string;
  text: string;
}

/** 正文不足这个字数就当「还没有上一版」，不生成要求（首次生成不该被上一版噪声干扰） */
const MIN_PREVIOUS_WORDS = 300;
const MAX_RULE_ITEMS = 4;
const MAX_SETTLE_ITEMS = 4;

export function collectChapterMisses(projectId: string, chapterIdx: number, db: Db): ChapterMiss[] {
  const ch = db
    .prepare(`SELECT id, content, word_count FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as
    | { id: string; content: string; word_count: number }
    | undefined;
  if (!ch?.content?.trim() || ch.word_count < MIN_PREVIOUS_WORDS) return [];

  const out: ChapterMiss[] = [];
  /** 已收录条目的归一化文本：门禁 10 的 detail 里往往已经把规则层的 3 条冲突全列了一遍 */
  const seen: string[] = [];
  const norm = (t: string): string => t.replace(/[\s\p{P}\p{S}]/gu, "");
  const push = (source: string, text: string): void => {
    const clean = text.trim();
    if (!clean) return;
    const n = norm(clean);
    if (n.length === 0) return;
    // 互相包含就算同一件事：长的（门禁 detail）先入，短的（规则逐条）自然不会重复
    for (const prev of seen) {
      if (prev.includes(n) || n.includes(prev)) return;
    }
    seen.push(n);
    out.push({ source, text: clean });
  };

  // 1. 章纲必达点：正文里没落地的（用和门禁 3 完全一致的模糊命中，避免两处口径打架）
  const oc = db
    .prepare(`SELECT must_hit_json FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { must_hit_json: string | null } | undefined;
  if (oc) {
    let mustHit: string[] = [];
    try {
      const parsed = JSON.parse(oc.must_hit_json ?? "[]");
      if (Array.isArray(parsed)) mustHit = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      mustHit = [];
    }
    for (const m of missingMustHits(mustHit, ch.content).slice(0, 6)) {
      push("章纲必达点", `必须写到：${m}`);
    }
  }

  // 2. 质量门禁：按「现在这一版正文」重算，不读历史 quality_json——
  //    历史记录可能是旧版本、旧口径（比如复读门禁修好前算出来的几百段假复读）。
  try {
    const metrics = computeMetrics(ch.content);
    const gates = evaluateGates(metrics, buildGateContext(projectId, chapterIdx, db, { text: ch.content }));
    for (const g of gates) {
      if (g.status !== "fail" || g.key === "event") continue; // 必达点上面已按条列出
      const detail = g.detail ? `｜${g.detail}` : "";
      push("质量门禁", `${g.name}：现在 ${g.value}${detail}；要求 ${g.expected}`);
    }
  } catch {
    /* 门禁算不出来就不带这一层，不要因此挡住重新生成 */
  }

  // 3. 规则自检：数值/物品/任务/别名/倒计时这类确定性冲突
  try {
    const rules = verifyContinuity(projectId, db, { from: chapterIdx, to: chapterIdx }).filter(
      (i) => i.severity === "error",
    );
    for (const r of rules.slice(0, MAX_RULE_ITEMS)) push("规则自检", `${r.type}：${r.description}`);
  } catch {
    /* 规则层不可用就跳过 */
  }

  // 4. 章末结算：状态卡对不上的偏差
  const settle = getSettleResult(projectId, chapterIdx, db);
  if (settle) {
    for (const d of settle.drift.slice(0, MAX_SETTLE_ITEMS)) push("章末结算", d);
  }

  return out;
}

/**
 * 渲染成 prompt 里的要求块。没有缺口就返回空串，调用方直接不拼。
 */
export function renderMisses(misses: ChapterMiss[]): string {
  if (misses.length === 0) return "";
  const grouped = new Map<string, string[]>();
  for (const m of misses) {
    const list = grouped.get(m.source) ?? [];
    list.push(m.text);
    grouped.set(m.source, list);
  }
  const lines: string[] = [
    "【上一版被质检标记的缺口（这次重写必须逐条兑现）】",
    "这一章已经写过一版，但下面这些点没做到。重写时每一条都要在正文里真正发生：",
  ];
  for (const [source, items] of grouped) {
    lines.push(`${source}：`);
    for (const t of items.slice(0, 8)) lines.push(`- ${t}`);
  }
  lines.push(
    "",
    "写完自查：上面每一条都能在正文里找到对应的情节或对白；宁可调整情节让它成立，也不要只在叙述里提一句就算完成。",
  );
  return lines.join("\n");
}
