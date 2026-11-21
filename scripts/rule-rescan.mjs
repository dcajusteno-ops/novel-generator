import { closeDb } from "../src/core/db/driver.ts";
import { ensureMigrated } from "../src/core/db/migrate.ts";
import { getAuditReport, saveAuditReport } from "../src/core/audit/audit.ts";
import { verifyContinuity, mergeRuleIssues } from "../src/core/continuity/verify.ts";

const projectId = process.argv.find((a) => a.startsWith("--project="))?.split("=")[1] ?? "01M7QPH32ACN44SJP7AY9M4VE6";
const db = ensureMigrated();
const report = getAuditReport(projectId, db);
if (!report) {
  console.log("没有已保存的检测报告，请先跑一次全书检测。");
  process.exit(0);
}
const beforeRules = report.issues.filter((i) => i.source === "rule");
const rest = report.issues.filter((i) => i.source !== "rule");
const freshRules = verifyContinuity(projectId, db);
const merged = mergeRuleIssues({ ...report, issues: rest }, freshRules);
saveAuditReport(projectId, merged, db);
console.log(`规则问题：旧 ${beforeRules.length} 条 → 新 ${freshRules.length} 条`);
console.log("报告 summary", JSON.stringify(merged.summary));
console.log("报告 stats", JSON.stringify(merged.stats));
closeDb();
