import { closeDb } from "../src/core/db/driver.ts";
import { ensureMigrated } from "../src/core/db/migrate.ts";
import { collectBalancePoints } from "../src/core/audit/ledgerChain.ts";
import { applyPatches } from "../src/core/audit/patch.ts";
import { getAuditReport, saveAuditReport } from "../src/core/audit/audit.ts";
import { hasDebtExplanation, verifyContinuity, mergeRuleIssues } from "../src/core/continuity/verify.ts";

const projectId = "01M7QPH32ACN44SJP7AY9M4VE6";
const apply = process.argv.includes("--apply");
const db = ensureMigrated();

// Only fix sign-loss pairs: same magnitude, opposite sign, and the negative
// chapter explains the debt ("\u8d1f\u503c"/"\u900f\u652f"...). Magnitude
// mismatches need authorial decisions and are left untouched.
const METRIC = "\u79ef\u5206";
const points = collectBalancePoints(projectId, METRIC, db).filter((p) => p.kind === "balance");
const byChapter = new Map();
for (const p of points) {
  const arr = byChapter.get(p.chapter) ?? [];
  arr.push(p);
  byChapter.set(p.chapter, arr);
}

const NUM_RE = /-?\d{1,3}(?:,\d{3})+|-?\d+(?:\.\d+)?/g;

function formatLike(value, sample) {
  const negative = value < 0;
  const abs = Math.abs(value);
  const withComma = sample.includes(",");
  const text = withComma ? Math.round(abs).toLocaleString("en-US") : String(Math.round(abs));
  return (negative ? "-" : "") + text;
}

function replaceValue(quote, fromValue, toValue) {
  const matches = [...quote.matchAll(NUM_RE)];
  const target = matches.find((m) => Number(m[0].replace(/,/g, "")) === fromValue);
  if (!target) return null;
  const next = formatLike(toValue, target[0]);
  if (next === target[0]) return null;
  return quote.slice(0, target.index) + next + quote.slice(target.index + target[0].length);
}

const chapterText = new Map();
for (const row of db.prepare("SELECT chapter_idx, content FROM chapter WHERE project_id = ?").all(projectId)) {
  chapterText.set(Number(row.chapter_idx), String(row.content));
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
  if (!issue.chapters || issue.chapters.length < 2) continue;
  const chs = [...new Set(issue.chapters)].sort((a, b) => a - b);
  for (let i = 0; i < chs.length; i++) {
    for (let j = i + 1; j < chs.length; j++) {
      const a = chs[i];
      const b = chs[j];
      const pa = (byChapter.get(a) ?? []).at(-1);
      const pb = (byChapter.get(b) ?? []).at(-1);
      if (!pa || !pb) continue;
      const va = pa.values[pa.values.length - 1];
      const vb = pb.values[pb.values.length - 1];
      if (va == null || vb == null || va === vb) continue;
      if (Math.sign(va) === Math.sign(vb) || Math.abs(va) !== Math.abs(vb)) continue;
      const negChapter = va < 0 ? a : b;
      const posChapter = va < 0 ? b : a;
      const negPoint = va < 0 ? pa : pb;
      const posPoint = va < 0 ? pb : pa;
      if (!hasDebtExplanation(chapterText.get(negChapter) ?? "", negPoint.quote)) continue;
      const nextQuote = replaceValue(posPoint.quote, Math.abs(va), va);
      if (!nextQuote) continue;
      const key = `${posChapter}|${va}`;
      if (seen.has(key)) continue;
      seen.add(key);
      plan.push({ chapter: posChapter, from: Math.abs(va), to: va, quote: posPoint.quote, nextQuote, desc: `sign lost vs ch${negChapter}` });
    }
  }
}

console.log(`sign candidates: ${plan.length}`);
for (const p of plan) console.log(`  ch${p.chapter} "${p.quote.slice(0, 50)}" -> "${p.nextQuote.slice(0, 50)}"`);

if (apply && plan.length) {
  let ok = 0;
  let fail = 0;
  for (const p of plan) {
    const res = applyPatches(
      projectId,
      [{ chapter: p.chapter, find: p.quote, replace: p.nextQuote, reason: "restore lost negative sign (debt ledger)" }],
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
