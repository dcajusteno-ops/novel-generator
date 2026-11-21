import { closeDb } from "../src/core/db/driver.ts";
import { ensureMigrated } from "../src/core/db/migrate.ts";
import { collectBalancePoints } from "../src/core/audit/ledgerChain.ts";
import { applyPatches } from "../src/core/audit/patch.ts";
import { getAuditReport, saveAuditReport } from "../src/core/audit/audit.ts";
import { verifyContinuity, mergeRuleIssues } from "../src/core/continuity/verify.ts";

const projectId = "01M7QPH32ACN44SJP7AY9M4VE6";
const apply = process.argv.includes("--apply");
const db = ensureMigrated();

// Only balance metrics. Percentages are real ups and downs; countdowns are clocks.
// "\u79ef\u5206" = jifen (points), "\u5bff\u547d" = shouming (lifespan).
const METRICS = ["\u79ef\u5206", "\u5bff\u547d"];
const cache = new Map();
for (const metric of METRICS) cache.set(metric, collectBalancePoints(projectId, metric, db));

const NUM_RE = /-?\d{1,3}(?:,\d{3})+|-?\d+(?:\.\d+)?/g;

function formatLike(value, sample) {
  const negative = value < 0;
  const abs = Math.abs(value);
  const withComma = sample.includes(",");
  const isFloat = sample.includes(".");
  const text = isFloat ? String(abs) : withComma ? Math.round(abs).toLocaleString("en-US") : String(Math.round(abs));
  return (negative ? "-" : "") + text;
}

function replaceValue(quote, fromValue, toValue) {
  const matches = [...quote.matchAll(NUM_RE)];
  if (!matches.length) return null;
  const target = matches.find((m) => Number(m[0].replace(/,/g, "")) === fromValue);
  if (!target) return null;
  const next = formatLike(toValue, target[0]);
  if (next === target[0]) return null;
  return quote.slice(0, target.index) + next + quote.slice(target.index + target[0].length);
}

const report = getAuditReport(projectId, db);
if (!report) {
  console.log("no audit report");
  process.exit(1);
}

const plan = [];
const seen = new Set();
for (const issue of report.issues) {
  if (!["error", "warn"].includes(issue.severity)) continue;
  const text = `${issue.description} ${issue.suggestion ?? ""}`;
  const metrics = METRICS.filter((m) => text.includes(m));
  if (!metrics.length) continue;
  for (const metric of metrics) {
    const points = cache.get(metric).filter((p) => issue.chapters.includes(p.chapter));
    if (points.length < 2) continue;
    const byChapter = new Map();
    for (const p of points) byChapter.set(p.chapter, p);
    const chapters = [...byChapter.keys()].sort((a, b) => a - b);
    if (chapters.length < 2) continue;
    const a = chapters[0];
    const b = chapters[chapters.length - 1];
    const pa = byChapter.get(a);
    const pb = byChapter.get(b);
    const va = pa.values[pa.values.length - 1];
    const vb = pb.values[pb.values.length - 1];
    if (va == null || vb == null || va === vb) continue;
    const nextQuote = replaceValue(pa.quote, va, vb);
    if (!nextQuote) continue;
    const key = `${a}|${metric}|${va}|${vb}`;
    if (seen.has(key)) continue;
    seen.add(key);
    plan.push({
      chapter: a,
      metric,
      from: va,
      to: vb,
      quote: pa.quote,
      nextQuote,
      laterChapter: b,
      desc: issue.description.slice(0, 44),
    });
  }
}

console.log(`candidates: ${plan.length} (later chapter wins)`);
for (const p of plan) {
  console.log(`  ch${p.chapter} ${p.metric}: ${p.from} -> ${p.to} (align ch${p.laterChapter}) "${p.quote.slice(0, 48)}"`);
}

if (apply && plan.length) {
  let ok = 0;
  let fail = 0;
  for (const p of plan) {
    const res = applyPatches(
      projectId,
      [{ chapter: p.chapter, find: p.quote, replace: p.nextQuote, reason: "numeric chain: later chapter wins" }],
      db,
    );
    if (res.applied.length) ok++;
    else {
      fail++;
      console.log(`  reject ch${p.chapter}: ${JSON.stringify(res.rejected)}`);
    }
  }
  console.log(`applied ${ok}, failed ${fail}`);
  const freshReport = getAuditReport(projectId, db);
  if (freshReport) {
    const fresh = verifyContinuity(projectId, db);
    const merged = mergeRuleIssues(
      { ...freshReport, issues: freshReport.issues.filter((i) => i.source !== "rule") },
      fresh,
    );
    saveAuditReport(projectId, merged, db);
    console.log("rule layer rescanned", JSON.stringify(merged.summary));
  }
}
closeDb();
