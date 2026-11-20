#!/usr/bin/env node
/**
 * 质量门禁的自测：逐条验证规则层的行为，不依赖模型、不依赖数据库。
 *   node scripts/quality-check.mjs
 */
let fail = 0;
let pass = 0;
const ok = (m) => {
  pass++;
  console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
};
const bad = (m) => {
  fail++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${m}`);
};

const { computeMetrics, scanPhrases, AI_WORDS } = await import("../src/core/quality/metrics.ts");
const { evaluateGates, judge } = await import("../src/core/quality/gates.ts");

const gate = (text, ctx = { intensity: "soft" }) => {
  const m = computeMetrics(text);
  const r = evaluateGates(m, ctx);
  return { m, r, by: Object.fromEntries(r.map((x) => [x.key, x])) };
};

console.log("\n=== 1. AI 味：最长匹配、不重叠 ===");
{
  const hits = scanPhrases("空气仿佛凝固了，他仿佛看见了什么。", AI_WORDS);
  const frozen = hits.find((h) => h.word === "空气仿佛凝固")?.count ?? 0;
  const fangfo = hits.find((h) => h.word === "仿佛")?.count ?? 0;
  if (frozen === 1 && fangfo === 1) ok(`「空气仿佛凝固」计 1 次 + 独立「仿佛」计 1 次（共 ${frozen + fangfo}）`);
  else bad(`计数错误：空气仿佛凝固=${frozen} 仿佛=${fangfo}`);

  const single = scanPhrases("他静静地站着，静静地看着。", AI_WORDS);
  const total = single.reduce((s, h) => s + h.count, 0);
  if (total === 2) ok(`「静静地」「静静地」计 2 次，未被「静静」重复计数（共 ${total}）`);
  else bad(`静静类计数错误：${JSON.stringify(single)}`);
}

console.log("\n=== 2. 对话段识别（修正 B4）===");
{
  const withAttribution = `赵崇说：“从今天起，你负责把宗门三个月的流水重新抄一遍，抄不完就别吃饭了。”
“我不抄。”
他低下头，看着那本账簿。`;
  const m = computeMetrics(withAttribution);
  const p1 = m.paragraphs[0];
  if (p1.isDialog) ok(`「张三说：“…”」被判为对话段（引号占比 ${(p1.dialogRatio * 100).toFixed(0)}%）`);
  else bad(`「张三说：“…”」未被识别为对话段（占比 ${(p1.dialogRatio * 100).toFixed(0)}%）`);

  const plain = computeMetrics("他低下头，看着那本账簿，封皮已经烂得看不出颜色。");
  if (!plain.paragraphs[0].isDialog) ok("纯叙述段未被误判为对话");
  else bad("纯叙述段被误判为对话");
}

console.log("\n=== 3. 景物开篇 vs 冲突开篇 ===");
{
  const scenery = gate("　　天刚蒙蒙亮，远处的山峦在雾气里若隐若现，风从山谷里吹过来，带着一点湿气。");
  if (scenery.by.opening.status === "fail") ok(`景物开篇判 fail（${scenery.by.opening.value}）`);
  else bad(`景物开篇未判 fail：${scenery.by.opening.status}`);

  const conflict = gate("　　他一脚踹开门，屋里的人全站起来了。");
  if (conflict.by.opening.status === "pass") ok(`动作开篇判 pass（${conflict.by.opening.value}）`);
  else bad(`动作开篇未判 pass：${conflict.by.opening.status}`);
}

console.log("\n=== 4. 章末断章 ===");
{
  const hooked = gate("他翻开最后一页。上面只有一行字：林昭，三日后，死于剑下。");
  if (hooked.by.hook.status === "pass") ok(`断章信号命中：${hooked.by.hook.value}`);
  else bad(`断章未命中：${hooked.by.hook.value}`);

  const flat = gate("他把账簿收进怀里，转身回屋，准备睡觉，明天还要早起扫地。");
  if (flat.by.hook.status === "fail") ok("平收判 fail");
  else bad(`平收未判 fail：${flat.by.hook.value}`);
}

console.log("\n=== 5. 超长段 / 字数 ===");
{
  const long = gate("字".repeat(150) + "。");
  if (long.by.longPara.status === "fail") ok(`150 字单段判 fail（${long.by.longPara.value}）`);
  else bad("超长段未判 fail");

  const short = gate("他推开门。", { intensity: "strong" });
  if (short.by.words.status === "fail") ok(`短文本在 strong 档判字数不足（${short.by.words.value}）`);
  else bad("字数门禁未生效");
}

console.log("\n=== 6. 缺数据时明确 skip，不假装通过 ===");
{
  const g = gate("他推开门，屋里没人。可是桌上多了一只碗。", { intensity: "strong" });
  const skipped = g.r.filter((x) => x.status === "skipped").map((x) => x.key);
  if (skipped.length >= 4) ok(`无项目上下文时 skip ${skipped.length} 项：${skipped.join(",")}`);
  else bad(`skip 逻辑异常：${JSON.stringify(skipped)}`);

  const withData = gate("他推开门，屋里没人。可是桌上多了一只碗。", {
    intensity: "strong",
    outline: { mustHit: ["多了一只碗"] },
  });
  if (withData.by.event.status === "pass") ok("有章纲时必须点命中判 pass");
  else bad(`必达点判定异常：${withData.by.event.status} ${withData.by.event.value}`);
}

console.log("\n=== 7. 综合判定 ===");
{
  const awful = gate(
    "　　天亮了，云很淡，风很轻。\n\n" +
      "他缓缓地抬起头，眼中闪过一丝复杂的神色，仿佛在诉说什么，空气仿佛凝固了。\n\n" +
      "".padEnd(10) +
      "他".repeat(140) + "。",
    { intensity: "strong" },
  );
  const v = judge(awful.r);
  if (v.verdict === "fail" && v.errors.length >= 2) ok(`劣质文本判 fail，error ${v.errors.length} 条：${v.errors.map((e) => e.name).join("、")}`);
  else bad(`综合判定异常：${v.verdict} errors=${v.errors.length}`);
}

console.log(`\n${fail === 0 ? `\x1b[32m全部通过（${pass} 项）\x1b[0m` : `\x1b[31m${fail} 项失败\x1b[0m`}\n`);
process.exit(fail === 0 ? 0 : 1);
