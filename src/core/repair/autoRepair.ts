import type { JobProgress } from "../jobs/runner.ts";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { runAudit, refreshLocalAuditIssues, getAuditReport, diffAuditIssues, saveAuditReport, type AuditReport } from "../audit/audit.ts";
import { fixAuditIssues, isFixable } from "../audit/fix.ts";
import { rebuildStates } from "../state/state.ts";
import { applyLockedFacts, getAdjudicated } from "../continuity/facts.ts";
import { mergeRuleIssues, verifyContinuity } from "../continuity/verify.ts";

/**
 * 全书自动修复：一条命令/一个按钮完成「状态卡 → 检测 → 逐条模型修复 → 复检」的闭环。
 *
 * 设计原则：
 * - 全部由模型定位与改写（数值类走编号改数，其他走定点补丁 → 句子级兜底）；
 * - 每条修复都要过单条复检，复检不过自动回滚，不会留下半成品；
 * - 反复迭代到「某一批一条都修不动」或达到轮数上限为止；
 * - 不自动改台账数字（经验证会把余额改坏），台账只做只读核对。
 */

export interface AutoRepairOptions {
  from?: number;
  to?: number;
  /** 最多跑几批，默认 12 批（每批 fixBatch 条） */
  maxRounds?: number;
  /** 每批修多少条，默认 10 */
  fixBatch?: number;
  /** 是否先重建状态卡，默认 true（缓存命中会跳过） */
  rebuildState?: boolean;
}

export interface AutoRepairResult {
  chapters: number;
  state: { extracted: number; skipped: number; failed: number } | null;
  rounds: number;
  done: number;
  failed: number;
  skipped: number;
  needsRewrite: number;
  before: { errors: number; warnings: number };
  after: { errors: number; warnings: number };
  /** 以「开跑时那份问题清单」为基准的收敛情况：检测措辞会波动，单看前后条数不可靠 */
  original: { total: number; resolved: number; retained: number; newFound: number };
  report: AuditReport | null;
}

function ignoredSet(projectId: string, db: Db): Set<string> {
  const row = db.prepare("SELECT value_json FROM app_config WHERE key = ?").get(`audit_ignored:${projectId}`) as
    | { value_json: string }
    | undefined;
  if (!row) return new Set();
  try {
    const arr = JSON.parse(row.value_json);
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch {
    return new Set();
  }
}

export async function autoRepair(
  projectId: string,
  ctx: { setProgress: (p: JobProgress) => void; signal: AbortSignal },
  db: Db = ensureMigrated(),
  opts: AutoRepairOptions = {},
): Promise<AutoRepairResult> {
  const { from, to } = opts;
  const maxRounds = opts.maxRounds ?? 12;
  const fixBatch = Math.max(1, Math.min(20, opts.fixBatch ?? 10));

  const rows = db
    .prepare(
      `SELECT COUNT(*) AS n FROM chapter WHERE project_id = ? AND word_count > 300
        ${from ? "AND chapter_idx >= ?" : ""} ${to ? "AND chapter_idx <= ?" : ""}`,
    )
    .get(projectId, ...([from, to].filter((v) => v != null) as number[])) as unknown as { n: number };
  const chapters = rows?.n ?? 0;
  if (!chapters) throw new Error("没有已写完的章节可修复");

  // 1) 状态卡：让修复时的数值/物品基线是最新的（同 hash 自动跳过）
  let state: AutoRepairResult["state"] = null;
  if (opts.rebuildState !== false) {
    ctx.setProgress({ done: 0, total: chapters, message: "重建状态卡（数值/物品/阶位基线）…" });
    state = await rebuildStates(projectId, ctx, db, { from, to });
    ctx.setProgress({ message: `状态卡：新抽 ${state.extracted}，跳过 ${state.skipped}，失败 ${state.failed}` });
  }

  // 2) 已裁决事实先落库（L2）：同一冲突链不再每轮重新猜
  const factsApplied = applyLockedFacts(projectId, db);
  if (factsApplied.applied || factsApplied.rejected) {
    ctx.setProgress({
      done: 0,
      total: 1,
      message: `已锁定事实回写：应用 ${factsApplied.applied} 处、跳过 ${factsApplied.rejected} 处（${factsApplied.chapters.length} 章）`,
    });
  }

  // 3) 全书检测 + 规则层扫描，合成一份问题清单（L1 + L4 事实键）
  ctx.setProgress({ done: 0, total: 1, message: "全书检测…" });
  await runAudit(projectId, { from, to }, ctx, db);
  refreshLocalAuditIssues(projectId, db);
  const audited = getAuditReport(projectId, db);
  if (!audited) throw new Error("检测没有产出报告");
  const rules = verifyContinuity(projectId, db, { from, to });
  const merged = mergeRuleIssues(audited, rules);
  saveAuditReport(projectId, merged, db);
  const first = getAuditReport(projectId, db)!;
  const before = { errors: first.summary.errors, warnings: first.summary.warnings };

  // 3) 逐批修复，直到连续两批没有任何进展
  const attempts = new Map<string, number>();
  const keyOf = (issue: { id?: string; fingerprint?: string; type: string; chapters: number[]; description: string }) =>
    issue.id ?? issue.fingerprint ?? `${issue.type}|${issue.chapters.join(",")}|${issue.description.slice(0, 30)}`;

  let rounds = 0;
  let done = 0;
  let failed = 0;
  let skipped = 0;
  let needsRewrite = 0;
  let stalled = 0;

  for (let round = 1; round <= maxRounds; round++) {
    if (ctx.signal.aborted) break;
    const report = getAuditReport(projectId, db);
    if (!report) break;
    const ignored = ignoredSet(projectId, db);
    const adjudicated = new Set(getAdjudicated(projectId, db));
    const candidates = report.issues
      .map((issue, i) => ({ issue, i }))
      .filter(
        ({ issue }) =>
          isFixable(issue) &&
          !ignored.has(issue.fingerprint ?? issue.id ?? "") &&
          !adjudicated.has(issue.id ?? "") &&
          (attempts.get(keyOf(issue)) ?? 0) < 2,
      );
    if (!candidates.length) break;

    const picks = candidates.slice(0, fixBatch).map((c) => c.i);
    for (const i of picks) {
      const k = keyOf(report.issues[i]);
      attempts.set(k, (attempts.get(k) ?? 0) + 1);
    }
    rounds = round;
    ctx.setProgress({
      done: round,
      total: maxRounds,
      message: `第 ${round} 批：修 ${picks.length} 条（可修 ${candidates.length} / 共 ${report.issues.length}）`,
    });
    const res = await fixAuditIssues(projectId, picks, ctx, db);
    done += res.done;
    failed += res.failed;
    skipped += res.skipped;
    needsRewrite += res.needsRewrite;
    const afterTotal = res.report.summary.errors + res.report.summary.warnings;
    ctx.setProgress({
      message: `第 ${round} 批完成：解决 ${res.done}，回滚/仍存在 ${res.failed}，跳过 ${res.skipped}；问题数 ${afterTotal}`,
    });
    if (res.done === 0) stalled += 1;
    else stalled = 0;
    if (stalled >= 2) break;
  }

  // 5) 终检：模型检测 + 规则层复扫（L1 独立于模型，同一事实每轮 id 不变）
  ctx.setProgress({ done: 0, total: 1, message: "修复后终检…" });
  if (!ctx.signal.aborted) {
    await runAudit(projectId, { from, to }, ctx, db);
    refreshLocalAuditIssues(projectId, db);
    const rep = getAuditReport(projectId, db);
    if (rep) {
      const finalRules = verifyContinuity(projectId, db, { from, to });
      const mergedFinal = mergeRuleIssues(rep, finalRules);
      // 已裁决（以某章为准）的问题算「有终态」，不再计入未处理
      const adj = new Set(getAdjudicated(projectId, db));
      const issues = mergedFinal.issues.filter((i) => !adj.has(i.id ?? ""));
      saveAuditReport(
        projectId,
        {
          ...mergedFinal,
          issues,
          summary: {
            errors: issues.filter((i) => i.severity === "error").length,
            warnings: issues.filter((i) => i.severity === "warn").length,
            infos: issues.filter((i) => i.severity === "info").length,
          },
        },
        db,
      );
    }
  }
  const finalReport = getAuditReport(projectId, db);
  const after = finalReport
    ? { errors: finalReport.summary.errors, warnings: finalReport.summary.warnings }
    : { errors: 0, warnings: 0 };

  // 检测器每轮会重新措辞，单纯比较前后条数会误导；以开跑时的问题清单为基准统计收敛
  const diff = diffAuditIssues(first.issues, finalReport?.issues ?? []);
  const original = {
    total: first.issues.length,
    resolved: diff.resolvedCount,
    retained: diff.retained,
    newFound: diff.addedCount,
  };

  ctx.setProgress({
    done: 1,
    total: 1,
    message:
      `自动修复完成：解决 ${done}，回滚/仍存在 ${failed}，跳过 ${skipped}。` +
      `开跑时 ${original.total} 条问题中已解决 ${original.resolved} 条、仍匹配 ${original.retained} 条；` +
      `复查另检出 ${original.newFound} 条新表述（检测措辞波动，不等于修复失败）`,
  });

  return { chapters, state, rounds, done, failed, skipped, needsRewrite, before, after, original, report: finalReport };
}
