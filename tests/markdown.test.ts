import test from "node:test";
import assert from "node:assert/strict";
import { hasMarkdownArtifacts, stripMarkdownProse } from "../src/core/chapters/markdown.ts";

test("清理行首标题/引用/列表/分隔线", () => {
  const raw = "# 第七章 夜访\n\n> 他推开门。\n\n- 第一件事\n+ 第二件事\n* 第三件事\n\n---\n\n正文继续。";
  const out = stripMarkdownProse(raw);
  assert.equal(out.text.includes("#"), false);
  assert.equal(/>\s*他推开门/.test(out.text), false);
  assert.equal(/^-\s/m.test(out.text), false);
  assert.ok(out.text.includes("第一件事"));
  assert.ok(out.text.includes("正文继续。"));
});

test("清理成对加粗/斜体/行内代码，保留数字里的星号", () => {
  const raw = "他说：**别动。**\n\n她算了一下，3*4=12，然后说“*现在*走”。\n\n`提示：别回头`";
  const out = stripMarkdownProse(raw);
  assert.equal(out.text.includes("**"), false);
  assert.equal(out.text.includes("`"), false);
  assert.ok(out.text.includes("别动。"));
  assert.ok(out.text.includes("3*4=12"), "算术里的单个星号不应被吃掉");
  assert.ok(out.text.includes("现在"));
  assert.ok(out.text.includes("提示：别回头"));
});

test("代码围栏只去围栏、保留正文；表格去竖线保留单元格", () => {
  const raw = "```\n第一章 开始\n```\n\n| 时间 | 地点 |\n| --- | --- |\n| 夜里 | 书房 |";
  const out = stripMarkdownProse(raw);
  assert.equal(out.text.includes("```"), false);
  assert.equal(out.text.includes("|"), false);
  assert.ok(out.text.includes("第一章 开始"));
  assert.ok(out.text.includes("夜里"));
  assert.ok(out.text.includes("书房"));
});

test("链接/图片保留可读文字", () => {
  const out = stripMarkdownProse("他看了一眼[账本](https://example.com)和![截图](x.png)。");
  assert.equal(out.text.includes("http"), false);
  assert.ok(out.text.includes("账本"));
  assert.ok(out.text.includes("截图"));
});

test("纯正文不会被改动；带残留标记能被检测出来", () => {
  const plain = "他推开门，屋里没有人。\n\n桌上放着一封信。";
  const out = stripMarkdownProse(plain);
  assert.equal(out.changed, false);
  assert.equal(out.text, plain);
  assert.equal(hasMarkdownArtifacts(plain), false);
  assert.equal(hasMarkdownArtifacts("他说：**别动。**"), true);
  assert.equal(hasMarkdownArtifacts("# 第七章"), true);
});
