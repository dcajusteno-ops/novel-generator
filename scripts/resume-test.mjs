#!/usr/bin/env node
/**
 * 接续验证：13 块全确认 → 提交物化 → 4 段式开篇方案 → 逐项校验。
 *   node scripts/resume-test.mjs <projectId>
 */
import path from "node:path";

const cwd = process.cwd();
const projectId = process.argv[2] ?? "01M7PZ73W2PPKE97GR610W1ATY";

const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { getOverview, patchBlock } = await import("../src/core/overview/generate.ts");
const { commitOverview } = await import("../src/core/overview/commit.ts");
const { generatePlan, getPlan } = await import("../src/core/opening/plan.ts");

const db = ensureMigrated();
let state = getOverview(projectId, db);
console.log(`项目：${projectId}`);
console.log(`总览块：${state.blocks.length}，已确认 ${state.confirmed}`);

if (state.confirmed < state.blocks.length) {
  for (const b of state.blocks) {
    if (b.status === "confirmed" && b.validation.ok) continue;
    if (!b.validation.ok || !b.content) {
      console.log(`✗ ${b.label} 跳过：${b.validation.error ?? "无内容"}`);
      continue;
    }
    patchBlock(projectId, b.key, b.content, "confirmed", db);
  }
  state = getOverview(projectId, db);
  console.log(`确认后：${state.confirmed}/${state.blocks.length}`);
}

if (state.readyToCommit) {
  const r = commitOverview(projectId, db);
  console.log(`提交物化：设定 ${r.settings} / 人物 ${r.characters} / 弧线 ${r.arcs} / 节拍 ${r.beats}`);
} else {
  console.log("总览未全部确认，跳过提交（仍能测方案生成）");
}

const t0 = Date.now();
try {
  const plan = await generatePlan(projectId, db);
  console.log(`\n方案生成耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`校验问题 ${plan.validation.length} 条：`);
  for (const v of plan.validation) console.log(`  ${v.level === "error" ? "✗" : "建议"} ${v.field}：${v.message}`);

  console.log("\n三章拍数：");
  for (const c of plan.chapters) {
    console.log(`  第${c.chapterIdx}章：${c.beats.length} 拍，断章「${c.hookType}」，mustHit ${c.beats.reduce((s, b) => s + b.mustHit.length, 0)} 条`);
    console.log(`    ${c.beats.map((b) => b.beatType).join(" → ")}`);
  }
  console.log(`\ncanConfirm = ${plan.canConfirm}`);

  if (plan.canConfirm) {
    const { confirmPlan } = await import("../src/core/opening/plan.ts");
    confirmPlan(projectId, db);
    const final = getPlan(projectId, db);
    console.log(`确认后状态：${final.status}`);
  }
} catch (e) {
  console.log(`\n✗ 生成失败：${e.message}`);
  process.exitCode = 1;
}
