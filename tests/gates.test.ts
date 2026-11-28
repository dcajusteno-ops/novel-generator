import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateGates } from "../src/core/quality/gates.ts";
import { computeMetrics } from "../src/core/quality/metrics.ts";
import type { GateContext } from "../src/core/quality/gates.ts";

const baseCtx: GateContext = {
  targetWords: 1500,
  intensity: "strong",
  outline: { mustHit: [] },
} as unknown as GateContext;

function gatesFor(text: string) {
  return evaluateGates(computeMetrics(text), baseCtx);
}

test("结尾中途截断 → complete 门禁 fail", () => {
  const g = gatesFor("他推开门，看见五六个穿工");
  const complete = g.find((x) => x.key === "complete");
  assert.equal(complete?.status, "fail");
});

test("结尾有收束标点 → complete 门禁 pass", () => {
  const g = gatesFor("他推开门，看见五六个穿工装的人站在里面。");
  const complete = g.find((x) => x.key === "complete");
  assert.equal(complete?.status, "pass");
});

test("以引号收尾也算完整", () => {
  const g = gatesFor("她只说了一句：“明天见。”");
  assert.equal(g.find((x) => x.key === "complete")?.status, "pass");
});

function sized(cjk: number): string {
  return "字".repeat(cjk) + "。";
}

test("字数在 115% 以内 → 字数上限 pass", () => {
  const g = gatesFor(sized(1600));
  const ceil = g.find((x) => x.key === "wordCeiling");
  assert.equal(ceil?.status, "pass");
});

test("字数超过 115% → 字数上限 fail（warn 级）", () => {
  const g = gatesFor(sized(1800));
  const ceil = g.find((x) => x.key === "wordCeiling");
  assert.equal(ceil?.status, "fail");
  assert.equal(ceil?.level, "warn");
});

test("字数超过 135% → 字数上限 fail（error 级，触发压缩）", () => {
  const g = gatesFor(sized(2100));
  const ceil = g.find((x) => x.key === "wordCeiling");
  assert.equal(ceil?.status, "fail");
  assert.equal(ceil?.level, "error");
});

test("字数低于目标 60% → 字数下限 fail", () => {
  const g = gatesFor(sized(800));
  const word = g.find((x) => x.key === "words");
  assert.ok(word, "应存在字数门禁");
  assert.equal(word!.status, "fail");
});

test("字数在 60% 到 115% 之间 → 字数区间都 pass", () => {
  const g = gatesFor(sized(1200));
  assert.equal(g.find((x) => x.key === "words")?.status, "pass");
  assert.equal(g.find((x) => x.key === "wordCeiling")?.status, "pass");
});
﻿
test("规则自检有冲突 → 设定一致性门禁 fail 并列出冲突", () => {
  const g = evaluateGates(computeMetrics(sized(1200)), {
    ...baseCtx,
    text: "张三走进房间，他叫张三。",
    knownNames: ["张三"],
    ruleIssues: [{ type: "数值", description: "积分出现负数（-35）" }],
  });
  const c = g.find((x) => x.key === "consistency");
  assert.equal(c?.status, "fail");
  assert.equal(c?.level, "error");
  assert.match(c?.detail ?? "", /积分出现负数/);
});

test("规则自检无冲突 → 设定一致性 pass 并注明已自检", () => {
  const g = evaluateGates(computeMetrics(sized(1200)), {
    ...baseCtx,
    text: "张三走进房间，他叫张三。",
    knownNames: ["张三"],
    ruleIssues: [],
  });
  const c = g.find((x) => x.key === "consistency");
  assert.equal(c?.status, "pass");
  assert.match(c?.detail ?? "", /规则自检未发现/);
});

test("整段复读 → repeat 门禁 fail（error 级）", () => {
  const para = "林晚把铜钥匙插进去，轻轻转了三圈，锁开了，里面是房产证和笔记本。";
  const text = [para, para, para, "她站起来，把东西塞进兜里。"].join("\n\n");
  const g = evaluateGates(computeMetrics(text), { ...baseCtx, text });
  const r = g.find((x) => x.key === "repeat");
  assert.equal(r?.status, "fail");
  assert.equal(r?.level, "error");
});

test("无复读 → repeat 门禁 pass", () => {
  const text = [
    "她把钥匙插进去，转了三圈，锁开了。",
    "书房里烟味很重，桌上有七八个烟蒂。",
    "她蹲下来翻了两页，手在抖。",
  ].join("\n\n");
  const g = evaluateGates(computeMetrics(text), { ...baseCtx, text });
  assert.equal(g.find((x) => x.key === "repeat")?.status, "pass");
});

test("近似复读 1–2 段只告警（可能是刻意修辞）", () => {
  const text = [
    "保险柜里有两本房产证，都写着林晚和周砚共同共有，一本是城北的商铺。",
    "保险柜里有两本房产证、都写着林晚和周砚共同共有、一本是城北的商铺！",
    "她坐在书房地毯上，翻着那本黑色硬壳笔记本，一页一页地看。",
  ].join("\n\n");
  const g = evaluateGates(computeMetrics(text), { ...baseCtx, text });
  const r = g.find((x) => x.key === "repeat");
  assert.equal(r?.status, "fail");
  assert.equal(r?.level, "warn");
});
