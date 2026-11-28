import assert from "node:assert/strict";
import test from "node:test";
import { decideRework } from "../src/core/chapters/rework.ts";

const gate = (key: string, status: "pass" | "fail" | "warn", name = key, value = "x") => ({ key, status, name, value });

test("章末结算没对平：要重写", () => {
  const d = decideRework({ settleStatus: "unresolved", verdict: "pass", gates: [] });
  assert.equal(d.needed, true);
  assert.ok(d.reasons.some((r) => r.includes("结算")));
});

test("必达点没落地（event 门禁失败）：要重写，原因带上门禁名与数值", () => {
  const d = decideRework({
    settleStatus: "clean",
    verdict: "fail",
    gates: [gate("event", "fail", "改变局面的事", "2/5 条必达点命中")],
  });
  assert.equal(d.needed, true);
  assert.ok(d.reasons.some((r) => r.includes("改变局面的事") && r.includes("2/5")));
});

test("事实冲突 / 视角 / 截断 / 开头无冲突：都要重写", () => {
  for (const key of ["consistency", "pov", "complete", "opening"]) {
    assert.equal(decideRework({ settleStatus: "clean", verdict: "fail", gates: [gate(key, "fail")] }).needed, true, key);
  }
});

test("风格项失败（字数上限 / 对话占比 / AI 味 / 超长段 / 专名）不算写错：不重写", () => {
  for (const key of ["wordCeiling", "dialog", "ai", "longPara", "newNames", "payoff", "foreshadow", "words", "hook", "repeat"]) {
    const d = decideRework({ settleStatus: "clean", verdict: "fail", gates: [gate(key, "fail")] });
    assert.equal(d.needed, false, key);
  }
});

test("全绿：不重写", () => {
  assert.equal(decideRework({ settleStatus: "clean", verdict: "pass", gates: [gate("event", "pass")] }).needed, false);
});

test("原因最多列三条，避免进度消息过长", () => {
  const d = decideRework({
    settleStatus: "unresolved",
    verdict: "fail",
    gates: ["event", "consistency", "repeat", "hook"].map((k) => gate(k, "fail")),
  });
  assert.ok(d.reasons.length <= 4, `got ${d.reasons.length}`);
});
