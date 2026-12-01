import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateGates, type GateContext, type GateResult } from "../src/core/quality/gates.ts";
import { computeMetrics } from "../src/core/quality/metrics.ts";
import { hardFails, scoreGates, splitEnding } from "../src/core/chapters/repair.ts";

const baseCtx: GateContext = {
  targetWords: 2500,
  intensity: "strong",
  outline: { mustHit: [] },
} as unknown as GateContext;

/** 第 125 章真实结尾：语义上是「东西到手但不对」，但没有任何关键词 */
const CH125_TAIL = [
  "她把三张纸重新摞齐，对着回执核合计。第一张对得上，第二张对得上，第三张少了一笔。",
  "她又翻回备份重算，备份里也是这个数。",
  "打印机外壳还热着。她点开文件属性。",
  "修改时间：今天下午三点零四分。",
  "三点是复盘。复盘那间会议室，今天下午只坐了一个人。",
].join("\n\n");

function gate(key: string, status: GateResult["status"], level: GateResult["level"] = "error"): GateResult {
  return { id: 0, key, name: key, level, status, value: "", expected: "" };
}

test("句式层断章：第 125 章结尾「只坐了一个人」不再判平收", () => {
  const m = computeMetrics(CH125_TAIL);
  assert.ok(m.tailPatterns?.includes("只/仅＋反常细节"), `tailPatterns=${m.tailPatterns}`);
  const hook = evaluateGates(m, baseCtx).find((g) => g.key === "hook");
  assert.equal(hook?.status, "pass");
});

test("真平收的结尾仍然判 fail（不能为了放过 125 就放过所有收尾）", () => {
  const flat = "她把文件锁进抽屉，起身关灯，回宿舍睡了一觉。";
  const hook = evaluateGates(computeMetrics(flat), baseCtx).find((g) => g.key === "hook");
  assert.equal(hook?.status, "fail");
});

test("问句收尾/话被打断也算断章", () => {
  for (const text of ["他看着监控画面，忽然问了一句：“那第三个人是谁呢？”", "她刚要说出口，门被人从外面推开了——"]) {
    const hook = evaluateGates(computeMetrics(text), baseCtx).find((g) => g.key === "hook");
    assert.equal(hook?.status, "pass", text);
  }
});

test("scoreGates：硬伤优先于风格项，硬伤少的一版分更低（更好）", () => {
  const worse = scoreGates([gate("event", "fail"), gate("consistency", "fail"), gate("ai", "fail")]);
  const better = scoreGates([gate("event", "fail"), gate("wordCeiling", "fail")]);
  assert.ok(better.score < worse.score, `${better.score} < ${worse.score}`);
  assert.equal(better.hard.length, 1);
});

test("hardFails 不把字数上限当硬伤（该压缩，不该重写正文）", () => {
  const fails = hardFails([gate("wordCeiling", "fail"), gate("hook", "fail")]);
  assert.deepEqual(
    fails.map((g) => g.key),
    ["hook"],
  );
});

test("splitEnding：只切最后几段做结尾重写，前面正文原样保留", () => {
  const body = Array.from({ length: 10 }, (_, i) => `这是第 ${i + 1} 段正文，用来把前面的内容撑到足够长，保证头尾切分不会把整章都当成结尾。`).join("\n\n");
  const ending = ["她把三张纸重新摞齐，对着回执核合计。", "修改时间：今天下午三点零四分。", "三点是复盘。复盘那间会议室，今天下午只坐了一个人。"].join("\n\n");
  const split = splitEnding(`${body}\n\n${ending}`);
  assert.ok(split, "正常长度的章应该切得开");
  assert.ok(split.tail.endsWith("今天下午只坐了一个人。"), split.tail);
  assert.ok(split.head.startsWith("这是第 1 段正文"), split.head.slice(0, 40));
  assert.ok(split.head.includes(body.split("\n\n")[0]!), "第一段必须留在前面");
});

test("splitEnding：太短的正文切不出结尾，返回 null（不要误伤短章）", () => {
  assert.equal(splitEnding("第一段。\n\n第二段。\n\n第三段。"), null);
});
