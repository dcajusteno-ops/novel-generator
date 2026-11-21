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
