import fs from "node:fs";
import path from "node:path";
import { closeDb } from "../src/core/db/driver.ts";
import { ensureMigrated } from "../src/core/db/migrate.ts";
import { planNegativeNormalization, applyNegativeNormalization } from "../src/core/continuity/numericNormalize.ts";
import { verifyContinuity } from "../src/core/continuity/verify.ts";

const args = new Map();
for (const a of process.argv.slice(2)) {
  const [k, v] = a.replace(/^--/, "").split("=");
  args.set(k, v ?? "true");
}
const projectId = args.get("project") ?? "01M7QPH32ACN44SJP7AY9M4VE6";
const apply = args.get("apply") === "true";
const metric = args.get("metric");
const db = ensureMigrated();

const before = verifyContinuity(projectId, db).filter((i) => i.severity === "error" && i.type === "数值");
console.log(`规则层数值 error（改前）：${before.length}`);

const plan = planNegativeNormalization(projectId, db, { metrics: metric ? [metric] : undefined });
console.log(`计划修改 ${plan.edits.length} 处，跳过 ${plan.skipped.length} 处\n`);
for (const e of plan.edits) {
  console.log(`第${String(e.chapter).padStart(3)}章 [${e.metric}] ${e.oldValue} → ${e.newValue}  「${e.quote}」`);
}
if (plan.skipped.length) {
  console.log("\n--- 跳过 ---");
  for (const s of plan.skipped) console.log(`第${s.chapter}章 [${s.metric}] ${s.reason}：${s.quote}`);
}

fs.writeFileSync(path.resolve("data/numeric-plan.json"), JSON.stringify(plan, null, 2));
console.log("\n计划已写入 data/numeric-plan.json");

if (apply) {
  if (!plan.edits.length) {
    console.log("没有可应用的修改。");
  } else {
    const res = await applyNegativeNormalization(projectId, plan, db);
    console.log(`\n已应用 ${res.applied.length} 处，拒收 ${res.rejected.length} 处，涉及 ${res.before.size} 章`);
    for (const r of res.rejected) console.log(`拒收 第${r.chapter}章：${r.reason} 「${r.find}」`);
  }
  const after = verifyContinuity(projectId, db).filter((i) => i.severity === "error" && i.type === "数值");
  console.log(`规则层数值 error（改后）：${after.length}`);
}
closeDb();
