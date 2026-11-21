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
