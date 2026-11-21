import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { collectBalancePoints } from "../audit/ledgerChain.ts";
import { countOccurrences } from "../audit/locate.ts";
import { applyPatches, type ApplyPatchesResult, type PatchProposal } from "../audit/patch.ts";
import { hasDebtExplanation } from "./verify.ts";

/**
 * 确定性数值归一（L1 的“程序层”）。
 *
 * 只做一件事：把“不可能为负”的指标（积分/寿命/百分比类）里出现的负值
 * 收敛为 0，并保留原句格式。它不猜测收支、不重写叙事，因此可 dry-run、
 * 可整批回滚。同章多个不同数值（例如融合度在一章内真的从 12% 涨到 100%）
 * 不在此层处理，交给规则层列出、作者选边。
 */

const NON_NEGATIVE_METRICS = ["积分", "寿命", "融合度", "清醒度", "意识稳定性", "完整度", "污染率"];

export interface NormEdit {
  chapter: number;
  metric: string;
  quote: string;
  newQuote: string;
  oldValue: number;
  newValue: number;
  reason: "negative" | "negative-start";
  occurrences: number;
}

export interface NormPlan {
  edits: NormEdit[];
  skipped: { chapter: number; metric: string; quote: string; reason: string }[];
  metrics: string[];
}

/** 把引文里的负数值改成 0（保留正数、标点、空格）。 */
function clampQuote(quote: string): string {
  return quote.replace(/-[\d,]+/g, "0");
}

export function planNegativeNormalization(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: { metrics?: string[] } = {},
): NormPlan {
  const metrics = opts.metrics?.length ? opts.metrics : NON_NEGATIVE_METRICS;
  const chapters = new Map<number, string>();
  for (const row of db
    .prepare("SELECT chapter_idx, content FROM chapter WHERE project_id = ? AND word_count > 300 ORDER BY chapter_idx")
    .all(projectId) as unknown as { chapter_idx: number; content: string }[]) {
    chapters.set(row.chapter_idx, row.content);
  }

  const edits: NormEdit[] = [];
  const skipped: NormPlan["skipped"] = [];

  for (const metric of metrics) {
    for (const point of collectBalancePoints(projectId, metric, db)) {
      // delta 是“扣了多少/奖励多少”，负数代表方向，不是余额，不能归一。
      if (point.kind === "delta") continue;
      const values = point.values;
      const hasNegative = values.some((v) => v < 0);
      if (!hasNegative) continue;
      const content = chapters.get(point.chapter);
      if (!content) {
        skipped.push({ chapter: point.chapter, metric, quote: point.quote, reason: "章节正文缺失" });
        continue;
      }
      if (hasDebtExplanation(content, point.quote)) {
        skipped.push({ chapter: point.chapter, metric, quote: point.quote, reason: "作者明写欠债机制，负数不是错误" });
        continue;
      }
      const occurrences = countOccurrences(content, point.quote);
      if (occurrences !== 1) {
        skipped.push({
          chapter: point.chapter,
          metric,
          quote: point.quote,
          reason: occurrences === 0 ? "引文在正文中找不到" : "引文出现多次，无法唯一定位",
        });
        continue;
      }
      const newQuote = clampQuote(point.quote);
      if (newQuote === point.quote) continue;
      const lastValue = values[values.length - 1]!;
      edits.push({
        chapter: point.chapter,
        metric,
        quote: point.quote,
        newQuote,
        oldValue: lastValue,
        newValue: 0,
        reason: values[0]! < 0 && point.kind === "transition" ? "negative-start" : "negative",
        occurrences,
      });
    }
  }

  edits.sort((a, b) => a.chapter - b.chapter || a.metric.localeCompare(b.metric));
  return { edits, skipped, metrics };
}

export async function applyNegativeNormalization(
  projectId: string,
  plan: NormPlan,
  db: Db = ensureMigrated(),
): Promise<ApplyPatchesResult & { requested: number }> {
  const byChapter = new Map<number, PatchProposal[]>();
  for (const edit of plan.edits) {
    const list = byChapter.get(edit.chapter) ?? [];
    list.push({
      chapter: edit.chapter,
      find: edit.quote,
      replace: edit.newQuote,
      reason: `确定性数值归一：${edit.metric} ${edit.oldValue} → 0`,
    });
    byChapter.set(edit.chapter, list);
  }
  const applied: ApplyPatchesResult["applied"] = [];
  const rejected: ApplyPatchesResult["rejected"] = [];
  const before = new Map<number, { content: string; status: string; wordCount: number; currentVersion: number }>();
  const versionIds: string[] = [];
  const qualityIds: string[] = [];
  const wordDelta = new Map<number, number>();

  for (const [chapter, patches] of [...byChapter.entries()].sort((a, b) => a[0] - b[0])) {
    const res = await applyPatches(projectId, patches, db, { note: "确定性数值归一" });
    applied.push(...res.applied);
    rejected.push(...res.rejected);
    for (const [idx, snap] of res.before) before.set(idx, snap);
    versionIds.push(...res.versionIds);
    qualityIds.push(...res.qualityIds);
    for (const [idx, d] of res.wordDelta) wordDelta.set(idx, (wordDelta.get(idx) ?? 0) + d);
  }

  return { applied, rejected, before: before as ApplyPatchesResult["before"], versionIds, qualityIds, wordDelta, requested: plan.edits.length };
}
