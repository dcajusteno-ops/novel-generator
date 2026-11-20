#!/usr/bin/env node
/**
 * 真实 LLM 全链路验证（会消耗 token）：
 *   建项目 → 填立项 → 确认 → 生成 13 块总览 → 逐块校验 → 打印结果
 *
 *   node scripts/live-test.mjs
 *   node scripts/live-test.mjs --commit    # 顺带提交物化
 */
import path from "node:path";

const cwd = process.cwd();
const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { createProject, getProject } = await import("../src/core/db/repos/project.ts");
const { ensureBrief, patchBrief, confirmBrief, toBriefData } = await import("../src/core/db/repos/brief.ts");
const { generateOverview, getOverview } = await import("../src/core/overview/generate.ts");
const { getLlmConfig } = await import("../src/core/config/store.ts");

const db = ensureMigrated();
const cfg = getLlmConfig(db);
if (!cfg?.apiKey) {
  console.error("没有可用的模型配置，先在设置页填 Key");
  process.exit(1);
}
console.log(`模型：${cfg.profileId} / ${cfg.model}\n`);

const project = createProject({ title: "残卷记账人", channel: "男频", genre: "玄幻", subGenre: "升级流", targetChapters: 60, chapterWords: 2300 });
ensureBrief(project.id);
patchBrief(project.id, {
  step: 6,
  channel: "男频",
  genre: "玄幻",
  subGenre: "升级流",
  tone: "terse",
  scale: "serial",
  targetChapters: 60,
  chapterWords: 2300,
  commercialIntensity: "strong",
  protagonistSeed: {
    archetype: "废柴逆袭",
    flaw: "太护短，为了一个不相干的人能把自己搭进去",
    want: "三日内凑齐妹妹的药钱",
    bottomLine: "不拿女人和孩子做筹码",
  },
  gfPreference: { type: "relic", name: "残卷账簿" },
  hookPreference: ["扮猪吃虎", "智斗"],
  mustHave: ["宗门", "账房"],
  avoid: ["重生", "后宫"],
  freeText: "一个被逐出宗门的杂役，靠一本残破账簿记下了所有人的命，包括自己的。",
});
confirmBrief(project.id);
console.log(`项目：${project.id}\n`);

const t0 = Date.now();
const seen = [];
try {
  const state = await generateOverview(
    project.id,
    {
      onEvent: (e) => {
        if (e.type === "batch.start") console.log(`▸ 生成批次：${e.message}`);
        if (e.type === "block.done") console.log(`  ✓ ${e.key}`);
        if (e.type === "batch.done") console.log(`✔ ${e.batch} 完成${e.message ? `（${e.message}）` : ""}`);
        if (e.type === "error") console.log(`✖ ${e.message}`);
        seen.push(e.type);
      },
    },
    db,
  );

  console.log(`\n耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
  console.log("=== 13 块校验 ===");
  let okCount = 0;
  for (const b of state.blocks) {
    const mark = b.validation.ok ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m";
    if (b.validation.ok) okCount++;
    console.log(`${mark} ${b.label.padEnd(8, "　")} ${b.status.padEnd(10)} ${b.validation.ok ? "" : b.validation.error}`);
  }
  console.log(`\n通过 ${okCount}/${state.blocks.length}`);

  if (okCount > 0) {
    console.log("\n=== 抽样内容 ===");
    const pickBlock = (k) => state.blocks.find((b) => b.key === k)?.content;
    const title = pickBlock("title");
    if (title?.candidates) {
      console.log("书名候选：");
      for (const c of title.candidates) console.log(`  · ${c.text} —— ${c.why}`);
    }
    const gf = pickBlock("golden_finger");
    if (gf) console.log(`\n金手指：${gf.name}（${gf.type}）\n  效果：${gf.effect}\n  限制：${(gf.limits ?? []).join("；")}\n  代价：${gf.cost}`);
    const p = pickBlock("protagonist");
    if (p) console.log(`\n主角：${p.name}｜${p.identity}\n  缺陷：${p.flaw}\n  底线：${p.bottomLine}`);
    const w = pickBlock("world");
    if (w) console.log(`\n世界：${w.oneLine}`);
  }

  if (process.argv.includes("--commit") && state.readyToCommit) {
    const { commitOverview } = await import("../src/core/overview/commit.ts");
    const r = commitOverview(project.id, db);
    console.log(`\n已提交物化：设定 ${r.settings} / 人物 ${r.characters} / 弧线 ${r.arcs} / 节拍 ${r.beats}`);
  }
  console.log(`\n项目 ID：${project.id}`);
} catch (e) {
  console.log(`\n✖ 失败：${e.message}`);
  process.exitCode = 1;
}
