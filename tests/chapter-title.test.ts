import assert from "node:assert/strict";
import test from "node:test";
import { cleanChapterTitle, titleFromContent } from "../src/core/chapters/title.ts";

test("去掉「第X章」前缀与首尾标点", () => {
  assert.equal(cleanChapterTitle("第3章 林霄进门。"), "林霄进门");
  assert.equal(cleanChapterTitle("第十二回：残卷（上）"), "残卷");
});

test("括号补充会被去掉", () => {
  assert.equal(cleanChapterTitle("林霄上门（本章为过渡）讨债"), "林霄上门 讨债");
});

test("在句号处收口，不再硬切半句", () => {
  assert.equal(
    cleanChapterTitle("林晚在 ICU 醒来。周砚站在床边。"),
    "林晚在 ICU 醒来",
  );
});

test("顿号不断开：长标题保留「引入有身份、有资源的对手」", () => {
  const title = cleanChapterTitle("引入有身份、有资源的对手宗门长老A，并展开");
  assert.ok(!title.endsWith("引入有身份"), `不该切在顿号处：${title}`);
  assert.ok(title.startsWith("引入有身份、有资源"), title);
});

test("超过 maxLen 时在虚词后断开或加省略号", () => {
  const long = "他必须学会在被发现之前调取完整记录并且安全离开仓库的通道";
  const title = cleanChapterTitle(long, 14);
  assert.ok(title.length <= 15, title);
});

test("纯空白返回空串", () => {
  assert.equal(cleanChapterTitle("   "), "");
  assert.equal(cleanChapterTitle("（）"), "");
});

test("titleFromContent 跳过纯对话段", () => {
  const content = [
    "“三日内，凑齐药材的定金。”管事的冷声。",
    "林霄抬起头，看着那批山药。东西不够。",
  ].join("\n");
  assert.equal(titleFromContent(content), "林霄抬起头，看着那批山药");
});
