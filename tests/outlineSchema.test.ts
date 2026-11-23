import assert from "node:assert/strict";
import test from "node:test";

const { bookOutlineSchema, validateBookOutline, volumePlanFor, MAX_PLAN_VOLUMES, MAX_VOLUMES } = await import(
  "../src/core/outline/generate.ts"
);
const { volumeContractSchema, ITEM_CHANGES } = await import("../src/core/outline/contract.ts");


function makeOutline(volumeCount: number, span = 500) {
  const volumes = Array.from({ length: volumeCount }, (_, i) => ({
    idx: i + 1,
    title: `第${i + 1}卷`,
    fromChapter: Math.floor((i * span) / volumeCount) + 1,
    toChapter: Math.floor(((i + 1) * span) / volumeCount),
    goal: "谁要什么被什么挡住",
  }));
  return {
    logline: "被废灵根的少年记下每一笔账，一步步清算所有人",
    theme: "记账与清算",
    ending: "主角清算完毕，把生死簿封存",
    acts: [
      { name: "建置", goal: "建立记账系统与仇恨清单", turn: "第一次翻账成功" },
      { name: "对抗", goal: "逐个清算宗门", turn: "发现系统也在记账" },
      { name: "解决", goal: "与系统的最终账目", turn: "把生死簿封存，所有账目结清" },
    ],
    volumes,
    foreshadowPlan: [1, 2, 3, 4, 5].map((i) => ({ key: `伏笔${i}`, plantAt: i, dueAt: span - 10 + i })),
    detail: {
      readerPromise: "每章都有账被翻开、有人被清算",
      coreConflict: "主角要清算仇人，系统要求他先攒够代价",
      protagonistArc: "从任人踩踏到执笔定罪",
      worldStakes: "清算失败则宗门继续吞人",
      emotionalLine: "从隐忍到主动出手",
      openingPromise: "前三章翻出第一笔旧账",
      midpoint: "主角发现自己也在账上",
      climax: "与宗主对账，代价是寿命",
      darkNight: "所有盟友被清算，主角孤身一人",
      characterArcs: [
        { name: "主角", role: "protagonist", want: "清算", flaw: "记仇", arc: "从隐忍到主动出手" },
        { name: "同伴", role: "allies", want: "赎罪", flaw: "逃避", arc: "从旁观到并肩出手" },
      ],
      factions: Array.from({ length: 2 }, (_, i) => ({
        name: `势力${i + 1}`,
        goal: "吞并资源",
        resource: "长老与灵矿",
        conflict: "与主角旧账冲突",
      })),
      subplots: Array.from({ length: 2 }, (_, i) => ({
        name: `支线${i + 1}`,
        setup: "埋下旧账",
        payoff: "翻出旧账",
        volumes: [1, volumeCount],
      })),
      turningPoints: Array.from({ length: 3 }, (_, i) => ({
        volumeIdx: i + 1,
        event: "翻出一笔旧账",
        impact: "仇恨升级",
      })),
      powerProgression: Array.from({ length: 3 }, (_, i) => ({
        volumeIdx: i + 1,
        gain: "多一条账目权限",
        cost: "寿命折损",
      })),
      pacingPlan: Array.from({ length: 3 }, (_, i) => ({
        volumeIdx: i + 1,
        pace: "fast" as const,
        note: "清算推进",
      })),
      taboos: ["不要写成无脑碾压"],
    },
  };
}

test("卷数按目标章数折算并有上限", () => {
  assert.equal(volumePlanFor(500), 33);
  assert.equal(volumePlanFor(8), 1);
  assert.equal(volumePlanFor(120), 8);
  // 单次规划上限与 schema 上限分开：1800 章的书规划 60 卷 × 30 章，schema 允许到 120 卷
  assert.equal(volumePlanFor(2000), MAX_PLAN_VOLUMES);
  assert.equal(volumePlanFor(1800), MAX_PLAN_VOLUMES);
  assert.equal(volumePlanFor(0), 1);
});

test("500 章 / 33 卷的全书大纲能通过 schema 与区间校验（旧版会在第 20 卷前失败）", () => {
  const parsed = bookOutlineSchema.parse(makeOutline(33));
  assert.equal(parsed.volumes.length, 33);
  assert.equal(parsed.volumes[32].idx, 33);
  assert.deepEqual(validateBookOutline(parsed, 500).filter((i) => i.level === "error"), []);
});

test("卷数超过 MAX_VOLUMES 仍被拦截", () => {
  assert.throws(
    () => bookOutlineSchema.parse(makeOutline(MAX_VOLUMES + 1)),
    new RegExp(`at most ${MAX_VOLUMES}|less than or equal to ${MAX_VOLUMES}`),
  );
});

test("物品变化接受 keep 与常见同义写法，不再让整卷卷纲报废", () => {
  const parse = (change: string) =>
    volumeContractSchema.parse({ numbers: [], items: [{ name: "生死簿", change, chapter: 5 }] }).items![0].change;

  assert.equal(parse("keep"), "keep");
  assert.equal(parse("持有"), "keep");
  assert.equal(parse("maintained"), "keep");
  assert.equal(parse("obtained"), "gain");
  assert.equal(parse("失去"), "lose");
  assert.equal(parse("修复"), "repair");
  assert.deepEqual([...ITEM_CHANGES], ["gain", "lose", "use", "destroy", "repair", "keep"]);
});

test("完全认不出的物品变化仍然报错", () => {
  assert.throws(
    () => volumeContractSchema.parse({ numbers: [], items: [{ name: "生死簿", change: "复制三份", chapter: 5 }] }),
    /物品变化只接受/,
  );
});
