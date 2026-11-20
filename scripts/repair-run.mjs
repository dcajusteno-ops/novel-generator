/**
 * 长篇修复流水线：状态卡 → 全书检测 → 定点修复 → 台账 → 状态卡刷新 → 终检
 *
 * 用法（在项目根目录）：
 *   STAGE=state   node scripts/repair-run.mjs          # 重建状态卡（可断点续跑）
 *   STAGE=audit   node scripts/repair-run.mjs          # 全书检测
 *   STAGE=fix     node scripts/repair-run.mjs          # 自动定点修复（按批，净增不为负即停）
 *   STAGE=rewrite node scripts/repair-run.mjs          # 结构性矛盾整章重写（每轮最多 4 条）
 *   STAGE=ledger  node scripts/repair-run.mjs          # 抽取并修正数值台账
 *   STAGE=report  node scripts/repair-run.mjs          # 打印当前报告摘要
 *   STAGE=chain   node scripts/repair-run.mjs          # 依次执行 state→audit→fix→ledger→state→audit
 *
 * 环境变量：PROJECT_ID、FROM、TO、FORCE=1、FIX_BATCH（默认 6）、MAX_REWRITES（默认 4）。
 * 在项目根放 data/repair.stop 可在当前条目后停止。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

const proj = process.env.PROJECT_ID || "01M7QPH32ACN44SJP7AY9M4VE6";
const stage = (process.env.STAGE || "report").toLowerCase();
const from = Number(process.env.FROM || 1);
const to = Number(process.env.TO || 0) || undefined;
const force = process.env.FORCE === "1";
const fixBatch = Math.max(1, Number(process.env.FIX_BATCH || 6));
const maxRewrites = Math.max(0, Number(process.env.MAX_REWRITES || 4));
const stopFile = path.join(root, "data", "repair.stop");

const { openDb } = await import("../src/core/db/driver.ts");
const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { getAuditReport } = await import("../src/core/audit/audit.ts");
const { runAudit } = await import("../src/core/audit/audit.ts");
const { refreshLocalAuditIssues } = await import("../src/core/audit/audit.ts");
const { fixAuditIssues, rewriteAuditIssue, isFixable } = await import("../src/core/audit/fix.ts");
const { rebuildStates } = await import("../src/core/state/state.ts");
const { extractLedger, applyLedgerFixes, getLedger } = await import("../src/core/ledger/ledger.ts");

const db = ensureMigrated();
const ac = new AbortController();
process.on("SIGINT", () => {
  console.log("\n收到中断，等待当前调用返回…");
  ac.abort();
});

const t0 = Date.now();
function log(...args) {
  const s = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(`[+${s}s]`, ...args);
}
function stopped() {
  return ac.signal.aborted || fs.existsSync(stopFile);
}
function pct(done, total) {
  return total > 0 ? `${Math.floor((done / total) * 100)}%` : "";
}
let lastLog = 0;
const onProgress = (p) => {
  const now = Date.now();
  if (now - lastLog < 1200 && (p.done ?? 0) < (p.total ?? 0)) return;
  lastLog = now;
  const bits = [p.message ?? ""];
  if (p.done != null && p.total != null) bits.push(`${p.done}/${p.total} ${pct(p.done, p.total)}`);
  if (p.current) bits.push(`当前：${String(p.current).slice(0, 40)}`);
  log("progress:", bits.filter(Boolean).join(" · "));
};

function summarize(report) {
  const s = report?.summary ?? { errors: 0, warnings: 0, infos: 0 };
  const st = report?.stats ?? {};
  return `${s.errors} error / ${s.warnings} warn；证据过滤 ${st.unverified ?? 0}，原始 ${st.rawLlm ?? 0}，失败分段 ${st.failedChunks ?? 0}`;
}

async function stageState() {
  const r = await rebuildStates(proj, { setProgress: onProgress, signal: ac.signal }, db, {
    from,
    to,
    force,
  });
  log(`状态卡完成：新抽 ${r.extracted}，跳过 ${r.skipped}，失败 ${r.failed}`);
  return r.failed === 0;
}

async function stageAudit() {
  const r = await runAudit(proj, { from, to }, { setProgress: onProgress, signal: ac.signal }, db);
  refreshLocalAuditIssues(proj, db);
  const fresh = getAuditReport(proj, db) ?? r;
  log(`检测完成：${summarize(fresh)}`);
  const byType = {};
  for (const i of fresh.issues) byType[i.type] = (byType[i.type] ?? 0) + 1;
  log("类型分布：", JSON.stringify(byType));
  return true;
}

function needsRewrite(issue) {
  return (
    issue.chapters.length > 3 ||
    /结构|顺序|重复|倒叙|视角|支线|剧情逻辑/.test(`${issue.type}${issue.description.slice(0, 40)}`)
  );
}

function ignoredSet() {
  const row = db.prepare("SELECT value_json FROM app_config WHERE key = ?").get(`audit_ignored:${proj}`);
  if (!row) return new Set();
  try {
    const arr = JSON.parse(row.value_json);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

async function stageFix() {
  let stalled = 0;
  // 同一轮里反复失败的条目（比如证据无法定位）不要每批都重试，每轮最多试 2 次
  const attempts = new Map();
  const keyOf = (issue) => issue.id ?? issue.fingerprint ?? `${issue.type}|${issue.chapters.join(",")}|${issue.description.slice(0, 30)}`;
  for (let round = 1; round <= 40; round++) {
    if (stopped()) {
      log("已请求停止");
      return false;
    }
    const report = getAuditReport(proj, db);
    if (!report) {
      log("没有检测报告，先跑 STAGE=audit");
      return false;
    }
    const ignored = ignoredSet();
    const candidates = report.issues
      .map((issue, i) => ({ issue, i }))
      .filter(
        ({ issue }) =>
          isFixable(issue) &&
          !needsRewrite(issue) &&
          !ignored.has(issue.fingerprint ?? issue.id ?? "") &&
          (attempts.get(keyOf(issue)) ?? 0) < 2,
      );
    if (candidates.length === 0) {
      log(`没有可自动修复的问题了（共 ${report.issues.length} 条，结构性 ${report.issues.filter(needsRewrite).length} 条）`);
      return true;
    }
    const picks = candidates.slice(0, fixBatch).map((c) => c.i);
    for (const i of picks) attempts.set(keyOf(report.issues[i]), (attempts.get(keyOf(report.issues[i])) ?? 0) + 1);
    const before = report.summary.errors + report.summary.warnings;
    log(`第 ${round} 批：修 ${picks.length} 条（剩余可修 ${candidates.length}）`);
    const res = await fixAuditIssues(proj, picks, { setProgress: onProgress, signal: ac.signal }, db);
    const after = res.report.summary.errors + res.report.summary.warnings;
    log(
      `第 ${round} 批完成：解决 ${res.done}，仍存在 ${res.failed}，跳过 ${res.skipped}，待重写 ${res.needsRewrite}；问题数 ${before} → ${after}`,
    );
    if (res.done === 0) stalled += 1;
    else stalled = 0;
    if (stalled >= 2) {
      log("连续两批没有解决任何问题，停止自动修复");
      return true;
    }
    if (after >= before) stalled += 1;
    if (stalled >= 2 && after >= before) {
      log("问题数连续没有下降，按 SOP 停止自动修复");
      return true;
    }
  }
  return true;
}

async function stageRewrite() {
  let n = 0;
  for (let round = 1; round <= maxRewrites; round++) {
    if (stopped()) break;
    const report = getAuditReport(proj, db);
    if (!report) break;
    const ignored = ignoredSet();
    const target = report.issues.findIndex(
      (issue) => needsRewrite(issue) && !ignored.has(issue.fingerprint ?? issue.id ?? ""),
    );
    if (target < 0) {
      log("没有待重写的结构性问题");
      return true;
    }
    const issue = report.issues[target];
    log(`重写 ${round}/${maxRewrites}：${issue.type} 第 ${issue.chapters.join("、")} 章`);
    try {
      const res = await rewriteAuditIssue(proj, target, { setProgress: onProgress, signal: ac.signal }, db);
      log(`重写结果：${res.resolved ? "已解决" : "未解决"} ${res.note ?? ""}`);
      n++;
    } catch (e) {
      log("重写失败：", (e && e.message) || String(e));
    }
  }
  return true;
}

async function stageLedger() {
  const r = await extractLedger(proj, { setProgress: onProgress, signal: ac.signal }, db);
  log(`台账抽取：${r.events} 条事件，覆盖 ${r.chapters} 章，失败 ${r.failed}`);
  // 默认只读：这本书的数值本身长期不一致，滚算出来的"应有余额"会把正文改成负数。
  // 需要自动改数时显式 APPLY=1，并且只改有明确收支、且结果非负的条目。
  const apply = process.env.APPLY === "1";
  for (const metric of ["积分", "寿命"]) {
    const view = getLedger(proj, metric, db);
    log(`${metric} 台账：对不上 ${view.stats.mismatches} 处，过期 ${view.stats.staleChapters.length}，缺抽 ${view.stats.missingChapters.length}`);
    if (!apply) {
      if (view.stats.mismatches > 0) log(`${metric}：只报告不改正文（APPLY=1 才自动修正）`);
      continue;
    }
    if (view.stats.mismatches > 0) {
      const res = applyLedgerFixes(proj, metric, undefined, db);
      log(`${metric} 台账修正：改 ${res.changed.length} 章 / ${res.edits} 处，跳过 ${res.skipped}`);
    }
  }
  return true;
}

async function stageReport() {
  const report = getAuditReport(proj, db);
  if (!report) {
    log("没有检测报告");
    return true;
  }
  log(`报告：${summarize(report)}，范围 ${report.range?.from}-${report.range?.to}`);
  const st = db.prepare("SELECT count(*) AS c FROM chapter_state WHERE project_id = ?").get(proj);
  const lc = db.prepare("SELECT count(*) AS c FROM ledger_extract_cache WHERE project_id = ?").get(proj);
  const le = db.prepare("SELECT count(*) AS c FROM ledger_event WHERE project_id = ?").get(proj);
  log(`状态卡 ${st.c} 章，台账缓存 ${lc.c} 章，台账事件 ${le.c} 条`);
  for (const issue of report.issues.slice(0, 8)) {
    log(`- [${issue.severity}] ${issue.type} 第 ${issue.chapters.join("、")} 章：${issue.description.slice(0, 60)}`);
  }
  return true;
}

const stages = {
  state: stageState,
  audit: stageAudit,
  fix: stageFix,
  rewrite: stageRewrite,
  ledger: stageLedger,
  report: stageReport,
  chain: async () => {
    await stageState();
    await stageAudit();
    await stageFix();
    await stageLedger();
    await stageState();
    await stageAudit();
    await stageReport();
    return true;
  },
};

const fn = stages[stage];
if (!fn) {
  console.error(`未知 STAGE=${stage}`);
  process.exit(2);
}
log(`开始 STAGE=${stage}，项目 ${proj}，范围 ${from}-${to ?? "末尾"}，模型配置来自库内 app_config`);
try {
  await fn();
  log("全部完成");
} catch (e) {
  console.error("修复流水线异常：", e);
  process.exitCode = 1;
} finally {
  db.close();
}
