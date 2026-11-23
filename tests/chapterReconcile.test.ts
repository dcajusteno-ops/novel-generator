import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-reconcile-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const c = await import("../src/core/outline/contract.ts");
type VolumeContract = import("../src/core/outline/contract.ts").VolumeContract;
type ChapterContract = import("../src/core/outline/contract.ts").ChapterContract;

const volume = {
  numbers: [
    {
      metric: "积分",
      start: 0,
      end: 200,
      income: [{ chapter: 32, amount: 200, why: "结算任务" }],
      spends: [],
    },
  ],
  items: [{ name: "原主手机", chapter: 31, change: "use" as const }],
} as unknown as VolumeContract;

const prev = {
  numbersAfter: [{ metric: "积分", value: 0 }],
  itemsAfter: [{ name: "原主手机", status: "held" as const }],
} as unknown as ChapterContract;

test("没写收支却凭空加减数值：按卷纲收支计划改回上一章的值", () => {
  const { items, notes } = c.reconcileChapterStates(
    [
      {
        chapterIdx: 31,
        numbersAfter: [{ metric: "积分", value: -100 }],
        goal: "林晚在 ICU 醒来",
        scenes: ["病房对峙"],
        conflict: "周砚试探",
        infoGain: "原主记忆",
        mustHit: ["醒来"],
      },
      {
        chapterIdx: 32,
        numbersAfter: [{ metric: "积分", value: 500 }],
        goal: "结算隐藏任务",
        scenes: ["系统面板"],
        conflict: "任务倒计时",
        infoGain: "积分到账",
        mustHit: ["领取奖励 200 积分"],
      },
    ],
    { volume, prev, from: 31, to: 40 },
  );
  // 31 章计划里没有收支、正文也没有收支写法 → 改回 0
  assert.equal(items[0]!.numbersAfter[0]!.value, 0);
  assert.ok(notes.some((n) => n.includes("第31章") && n.includes("已按计划改成 0")));
  // 32 章计划里要 +200，模型写 500 但正文写了「领取奖励 200 积分」（有收支写法）→ 认可模型值
  assert.equal(items[1]!.numbersAfter[0]!.value, 500);
});

test("计划要求这一章动数值但模型漏写：自动补上计划值", () => {
  const { items, notes } = c.reconcileChapterStates(
    [
      {
        chapterIdx: 32,
        numbersAfter: [],
        goal: "结算隐藏任务",
        scenes: ["系统面板"],
        conflict: "倒计时",
        infoGain: "积分到账",
        mustHit: ["领取"],
      },
    ],
    { volume, prev, from: 31, to: 40 },
  );
  assert.equal(items[0]!.numbersAfter.length, 1);
  assert.equal(items[0]!.numbersAfter[0]!.value, 200);
  assert.ok(notes.some((n) => n.includes("补齐 积分 = 200")));
});

test("用掉的东西不能凭空变回持有：计划没写拿回/修复就改回 used", () => {
  const { items, notes } = c.reconcileChapterStates(
    [
      {
        chapterIdx: 31,
        numbersAfter: [],
        itemsAfter: [{ name: "原主手机", status: "held" as const }],
        goal: "林晚在 ICU 醒来",
        scenes: ["病房"],
        conflict: "周砚试探",
        infoGain: "原主记忆",
        mustHit: ["醒来"],
      },
      {
        chapterIdx: 33,
        numbersAfter: [],
        itemsAfter: [{ name: "原主手机", status: "held" as const }],
        goal: "找回手机",
        scenes: ["病房抽屉"],
        conflict: "护士阻拦",
        infoGain: "原主手机里有录音",
        mustHit: ["从抽屉里拿回原主手机"],
      },
    ],
    { volume, prev, from: 31, to: 40 },
  );
  // 31 章：计划是 use（手机被用掉），模型写 held 且正文没提拿回 → 改回 used
  assert.equal(items.find((x) => x.chapterIdx === 31)!.itemsAfter![0]!.status, "used");
  assert.ok(notes.some((n) => n.includes("原主手机")));
  // 33 章：正文写了「拿回」→ 认回 held
  assert.equal(items.find((x) => x.chapterIdx === 33)!.itemsAfter![0]!.status, "held");
});

test("渲染本卷收支计划：列出要动数值的章，并声明其他章不许动", () => {
  const text = c.renderChapterPlan(volume, 31, 40);
  assert.match(text, /本卷收支计划/);
  assert.match(text, /第 32 章：积分 \+200（结算任务）/);
  assert.match(text, /第 31 章：物品「原主手机」use/);
  assert.match(text, /没列到的章/);
});

test("拿回物品的说法：拉直与校验用同一批词，不会互相打架", async () => {
  const { reconcileChapterStates, validateChapterContracts, RECOVER_WORDS } = await import(
    "../src/core/outline/contract.ts"
  );
  // 「买到」原来只在拉直的白名单里，校验那边不认 → 拉直放过、校验报错，整批重排三次
  for (const word of ["买到", "归还", "修好", "重新获得", "夺回", "重铸"]) {
    assert.ok(RECOVER_WORDS.test(word), `${word} 应该算「拿回了」`);
  }
  const prev = {
    numbersAfter: [],
    itemsAfter: [{ name: "黑色硬壳笔记本", status: "used" as const }],
  };
  const cur = {
    chapterIdx: 211,
    goal: "林晚在旧货市场把笔记本买回来",
    scenes: ["旧货市场"],
    conflict: "摊主坐地起价",
    infoGain: "笔记本流到了黑市",
    mustHit: ["买到笔记本"],
    hookText: "摊主说这本来得不对",
    numbersAfter: [],
    itemsAfter: [{ name: "黑色硬壳笔记本", status: "held" as const }],
  };
  const rec = reconcileChapterStates([cur], { volume: null, prev, from: 211, to: 220 });
  assert.equal(rec.notes.length, 0, `不该改：${rec.notes.join("；")}`);
  const errors = validateChapterContracts([cur as never], {
    book: null,
    volume: null,
    volumeRange: { fromChapter: 211, toChapter: 220 },
    prev: prev as never,
  });
  assert.deepEqual(errors, []);
});

test("数值越界会被夹回全书上下限（积分不能为负、怨气消散度不超过 100）", async () => {
  const { reconcileChapterStates } = await import("../src/core/outline/contract.ts");
  const book = {
    metrics: [
      { name: "积分", start: 0, min: 0 },
      { name: "怨气消散度", start: 0, min: 0, max: 100 },
    ],
    powerLadder: [],
    keyItems: [],
    names: [],
  };
  const volume = {
    numbers: [{ metric: "积分", start: 125, end: -100, income: [], spends: [] }],
    items: [],
  };
  const cur = {
    chapterIdx: 211,
    goal: "林晚花掉 225 积分后账上只剩 -100",
    scenes: ["交易所"],
    conflict: "守卫拦人",
    infoGain: "积分被扣到负数",
    mustHit: ["交易所"],
    hookText: "账上负了",
    numbersAfter: [
      { metric: "积分", value: -100 },
      { metric: "怨气消散度", value: 125 },
    ],
    itemsAfter: [],
  };
  const rec = reconcileChapterStates([cur as never], {
    volume: volume as never,
    prev: null,
    from: 211,
    to: 220,
    book: book as never,
  });
  const nums = rec.items[0]!.numbersAfter;
  assert.equal(nums.find((n) => n.metric === "积分")!.value, 0);
  assert.equal(nums.find((n) => n.metric === "怨气消散度")!.value, 100);
  assert.equal(rec.notes.filter((n) => n.includes("上下限")).length, 2);
});
