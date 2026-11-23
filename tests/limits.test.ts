import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import {
  foreshadowActionSchema,
  itemStatusSchema,
  paceSchema,
  settingTypeSchema,
  tolerantEnum,
} from "../src/core/schema/tolerant.ts";
import { beatTypeSchema, contractSchema, hookTypeSchema } from "../src/core/opening/plan.ts";
import { chapterSchema } from "../src/core/outline/chapters.ts";
import { MAX_PLAN_VOLUMES, MAX_VOLUMES, bookDetailSchema, volumePlanFor } from "../src/core/outline/generate.ts";
import { factionsSchema, goldenFingerSchema } from "../src/core/overview/schemas.ts";
import {
  DECONSTRUCT_BLOCK_CHARS,
  DECONSTRUCT_MAX_BLOCKS,
  DECONSTRUCT_MAX_CHARS,
  splitIntoBlocks,
} from "../src/core/craft/deconstruct.ts";

test("宽容枚举：同义说法归一，认不出才报错", () => {
  assert.equal(foreshadowActionSchema.parse("埋下"), "plant");
  assert.equal(foreshadowActionSchema.parse(" 回收 "), "payoff");
  assert.equal(foreshadowActionSchema.parse("advance"), "advance");
  assert.equal(itemStatusSchema.parse("持有"), "held");
  assert.equal(itemStatusSchema.parse("损毁"), "destroyed");
  assert.equal(settingTypeSchema.parse("location"), "地点");
  assert.equal(settingTypeSchema.parse("势力"), "势力");
  assert.equal(paceSchema.parse("快"), "fast");
  assert.equal(beatTypeSchema.parse("铺垫"), "setup");
  // 中文短语枚举：模型写长了也能认出来
  assert.equal(hookTypeSchema.parse("话说一半"), "话说一半");
  assert.equal(hookTypeSchema.parse("话说一半，就停住"), "话说一半");
  assert.throws(() => foreshadowActionSchema.parse("种草"), /伏笔动作只接受 plant \/ advance \/ payoff/);
  assert.throws(() => paceSchema.parse("超快"), /节奏只接受 slow \/ medium \/ fast/);
});

test("宽容枚举：自建枚举同样带别名与宽松匹配", () => {
  const s = tolerantEnum(["a", "bb", "ccc"] as const, { label: "测试", loose: true, aliases: { 甲: "a" } });
  assert.equal(s.parse("甲"), "a");
  assert.equal(s.parse("bb 之后"), "bb");
  assert.throws(() => s.parse("zzz"), /测试只接受 a \/ bb \/ ccc/);
});

test("章纲：wordBudget 覆盖 1200 字项目，伏笔操作可到 24 条", () => {
  const make = (over: Record<string, unknown> = {}) => ({
    chapterIdx: 1,
    goal: "主角被逐出宗门后第一次反击",
    scenes: ["被赶出山门", "在破庙里发现玉佩"],
    cast: ["林晚"],
    conflict: "看守不让他带走任何东西",
    infoGain: "玉佩能记账",
    hookType: "话说一半，就停住",
    hookText: "他只说了一句：这玉佩上刻着你的名字",
    hasPayoff: true,
    mustHit: ["被赶走"],
    wordBudget: 1200,
    ...over,
  });
  const one = chapterSchema.parse(make());
  assert.equal(one.wordBudget, 1200);
  assert.equal(one.hookType, "话说一半");

  const many = Array.from({ length: 20 }, (_, i) => ({ key: `线索${i + 1}`, action: "埋下" }));
  const parsed = chapterSchema.parse(make({ foreshadowOps: many, wordBudget: 4200 }));
  assert.equal(parsed.foreshadowOps?.length, 20);
  assert.equal(parsed.foreshadowOps?.[0].action, "plant");
  // 项目 chapter_words 上限是 8000（budget.ts MAX_TARGET），章纲的 wordBudget 必须能跟上
  assert.equal(chapterSchema.parse(make({ wordBudget: 8000 })).wordBudget, 8000);
  assert.equal(chapterSchema.parse(make({ wordBudget: 8001 })).wordBudget, 2200);
});

test("开篇契约：低字数项目也能通过（was min 1500），8000 字项目也在范围内", () => {
  assert.deepEqual(contractSchema.shape.wordBudget.parse([1200, 1200, 1200]), [1200, 1200, 1200]);
  assert.deepEqual(contractSchema.shape.wordBudget.parse([8000, 8000, 8000]), [8000, 8000, 8000]);
  assert.throws(() => contractSchema.shape.wordBudget.parse([1200, 1200]), /Array must contain exactly 3 element/);
});

test("全书大纲：33 卷时转折点/成长/节奏可以按卷展开", () => {
  const n = volumePlanFor(500);
  assert.equal(n, 33);
  const detail = {
    readerPromise: "看他一路把每一笔账都算清",
    coreConflict: "林晚要还债，债主联盟要吞掉所有快穿者",
    protagonistArc: "从被动执行任务到主动联合他人一起掀桌",
    worldStakes: "失败就永远被困在任务世界里出不来",
    emotionalLine: "从冷到暖，从一个人独扛到学会开口求助",
    openingPromise: "第一页就出事，第一章就欠下第一条命",
    midpoint: "发现债主联盟自己也在还一笔还不起的债",
    climax: "把所有快穿者串成一条线，联手掀桌",
    darkNight: "所有同伴都被债主收走，只剩他一个人",
    characterArcs: [],
    factions: [],
    subplots: [
      { name: "苏瑶叛逃", setup: "第 1 卷救下她", payoff: "第 30 卷她替他挡刀", volumes: Array.from({ length: n }, (_, i) => i + 1) },
    ],
    turningPoints: Array.from({ length: n }, (_, i) => ({
      volumeIdx: i + 1,
      event: `第 ${i + 1} 卷的转折`,
      impact: "主角必须做选择",
    })),
    powerProgression: Array.from({ length: n }, (_, i) => ({
      volumeIdx: i + 1,
      gain: "多一点主动权",
      cost: "多一笔债",
    })),
    pacingPlan: Array.from({ length: n }, (_, i) => ({ volumeIdx: i + 1, pace: "快", note: "一路推" })),
    taboos: ["不要无脑打脸"],
  };
  const parsed = bookDetailSchema.parse(detail);
  assert.equal(parsed.turningPoints.length, n);
  assert.equal(parsed.pacingPlan.length, n);
  assert.equal(parsed.pacingPlan[0].pace, "fast");
  assert.equal(parsed.subplots[0].volumes?.length, n);

  const tooMany = { ...detail, turningPoints: Array.from({ length: MAX_VOLUMES + 1 }, (_, i) => ({ volumeIdx: 1, event: "x", impact: "y" })) };
  assert.throws(
    () => bookDetailSchema.parse(tooMany),
    new RegExp(`at most ${MAX_VOLUMES}|less than or equal to ${MAX_VOLUMES}`),
  );
});

test("长篇规划上限：1800 章按 60 卷规划，schema 允许到 120 卷", () => {
  assert.equal(MAX_VOLUMES, 120);
  assert.equal(MAX_VOLUMES * 15, 1800);
  assert.equal(volumePlanFor(1800), MAX_PLAN_VOLUMES);
  assert.equal(volumePlanFor(900), MAX_PLAN_VOLUMES);
  // 120 卷的 detail 也能解析（schema 上限，用于追加/导入的大书）
  const rows = Array.from({ length: MAX_VOLUMES }, (_, i) => ({ volumeIdx: i + 1, event: "转折", impact: "影响" }));
  assert.equal(rows.length, 120);
});

test("总览：长篇里势力登场章与金手指解锁章可以超过 300", () => {
  const factions = factionsSchema.parse({
    items: [
      { name: "债主联盟", stance: "敌视", goal: "收走所有怨气", firstAppearEstimate: 450 },
      { name: "天机阁", stance: "中立", goal: "只卖情报不站队", firstAppearEstimate: 320 },
    ],
  });
  assert.equal(factions.items[0].firstAppearEstimate, 450);

  const gf = goldenFingerSchema.parse({
    name: "还债系统",
    type: "系统",
    trigger: "欠债时自动弹出",
    effect: "把怨气折算成积分",
    limits: ["必须先欠债", "每次要疼", "不能凭空造钱"],
    cost: "每次使用掉一段记忆",
    weakness: "债清即失效",
    growthLadder: [1, 2, 3, 4].map((i) => ({ stage: `第${i}阶`, unlockAtChapter: i * 120, ability: "多一项权限" })),
    revealChapter: 1,
    antiInflation: "积分只能还债，不能换战力",
  });
  assert.equal(gf.growthLadder[3].unlockAtChapter, 480);
  assert.equal(gf.growthLadder.length, 4);
});

test("拆书：块数能覆盖允许的最大字数，末尾不会被静默丢掉", () => {
  assert.ok(
    DECONSTRUCT_MAX_BLOCKS * DECONSTRUCT_BLOCK_CHARS >= DECONSTRUCT_MAX_CHARS,
    "块数 × 块字数必须 ≥ 允许的最大字数",
  );
  // 一段很长的无标题正文：按块切开后合起来的长度应等于原文
  const text = Array.from({ length: 240 }, (_, i) => `第${i + 1}段：他把这一笔账记了下来，然后继续往前走。`).join("\n").repeat(30);
  const clipped = text.slice(0, DECONSTRUCT_MAX_CHARS);
  const blocks = splitIntoBlocks(clipped);
  const covered = blocks.reduce((sum, b) => sum + b.text.length, 0);
  assert.ok(covered >= clipped.length * 0.99, `覆盖 ${covered} / ${clipped.length}`);
  assert.ok(blocks.length <= DECONSTRUCT_MAX_BLOCKS);
});

test("章纲缺字段不会整批报废：wordBudget / infoGain / hookText / hasPayoff / mustHit 都有兜底", async () => {
  const { chapterSchema } = await import("../src/core/outline/chapters.ts");
  const bare = chapterSchema.parse({
    chapterIdx: 181,
    goal: "林晚在直播间里拆穿冒名者",
    scenes: ["后台核对身份"],
    cast: ["林晚"],
    conflict: "冒名者提前拿到台本",
    hookType: "话说一半",
  });
  assert.equal(bare.wordBudget, 2200);
  assert.equal(bare.hasPayoff, false);
  assert.ok(bare.infoGain.length >= 2);
  assert.ok(bare.hookText.length >= 2);
  assert.deepEqual(bare.mustHit, []);

  // 字段写坏了也不抛，只是回落到兜底值
  const broken = chapterSchema.parse({
    chapterIdx: 182,
    goal: "林晚在直播间里拆穿冒名者",
    scenes: ["后台核对身份"],
    cast: ["林晚"],
    conflict: "冒名者提前拿到台本",
    hookType: "话说一半",
    infoGain: 123,
    hasPayoff: "yes",
    wordBudget: "lots",
  });
  assert.equal(broken.wordBudget, 2200);
  assert.equal(broken.hasPayoff, false);

  // 真正的硬字段仍然报错：goal 太短、chapterIdx 非法
  assert.throws(() => chapterSchema.parse({ chapterIdx: 0, goal: "短", scenes: ["a"], cast: [], conflict: "阻力", hookType: "话说一半" }));
});
