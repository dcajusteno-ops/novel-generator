import assert from "node:assert/strict";
import { test } from "node:test";
import { numberInQuote } from "../src/core/state/state.ts";

test("阿拉伯数字命中", () => {
  assert.equal(numberInQuote(120000, "账户里还剩 120,000 积分"), true);
  assert.equal(numberInQuote(450, "手里剩四百五"), true);
});

test("中文数字命中", () => {
  assert.equal(numberInQuote(120000, "账户里还剩十二万积分"), true);
  assert.equal(numberInQuote(1200, "初始积分一千二"), true);
  assert.equal(numberInQuote(25000, "还差两万五"), true);
  assert.equal(numberInQuote(105, "一百零五块"), true);
});

test("不匹配的中文数字不误判", () => {
  assert.equal(numberInQuote(450, "只剩三个人"), false);
  assert.equal(numberInQuote(1000, "十二万积分"), false);
});
