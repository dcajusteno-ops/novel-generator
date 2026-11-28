import test from "node:test";
import assert from "node:assert/strict";
import {
  collapseNearDuplicateParagraphs,
  countNearDuplicateParagraphs,
  countNearDuplicateVariants,
  countRepeatedSentences,
  dedupeNearRepeatedParagraphs,
  dedupeRepeatedParagraphs,
  dedupeRepeatedSentences,
  dedupeSentenceLoops,
  collapseRepeatedShortLines,
  hasBrokenChars,
  normalizeStraightQuotes,
  sanitizeChapterText,
  scrubBrokenChars,
} from "../src/core/chapters/sanitize.ts";
import { cleanChapterText } from "../src/core/chapters/write.ts";

test("去掉 U+FFFD：连续段与夹杂在句子中间的都清掉", () => {
  const raw = "她声音发颤：“我不能说……忠诚锁……\uFFFD\uFFFD\uFFFD\n他推开门。";
  const out = scrubBrokenChars(raw);
  assert.equal(out.includes("\uFFFD"), false);
  assert.ok(out.includes("我不能说……忠诚锁……"));
  assert.ok(out.includes("他推开门。"));
});

test("去掉落单的 UTF-16 代理项，但保留正常汉字与 emoji", () => {
  const lone = `他笑了。${String.fromCharCode(0xd83d)}然后走了。`;
  const ok = "他笑了。🙂然后走了。";
  assert.equal(scrubBrokenChars(lone).includes(String.fromCharCode(0xd83d)), false);
  assert.equal(scrubBrokenChars(ok), "他笑了。🙂然后走了。");
});

test("hasBrokenChars：干净正文不误报", () => {
  assert.equal(hasBrokenChars("她点头：“走吧。”"), false);
  assert.equal(hasBrokenChars("她点头：\uFFFD“走吧。”"), true);
});

test("整段复读只保留首次出现，短句重复不动", () => {
  const para = "宋小雨的脸白了，嘴唇抿成一条线，刚才还软的眼神突然变得冷硬。";
  const short = "……";
  const raw = [para, "", short, "", "林晚把协议推过去。", "", para, "", short, "", para].join("\n");
  const out = dedupeRepeatedParagraphs(raw);
  assert.equal(out.split(para).length - 1, 1, "长段落应只剩一次");
  assert.equal(out.split(short).length - 1, 2, "短句（省略号）属于有意的修辞，不应去重");
  assert.ok(out.includes("林晚把协议推过去。"));
});

test("没有重复时原样返回，不多收空行", () => {
  const raw = "第一段内容足够长了吧。\n\n第二段内容也足够长了。";
  assert.equal(dedupeRepeatedParagraphs(raw), raw);
});

test("cleanChapterText：落库前一并清掉 ◆/� 与复读段落，同时保留标题行清理", () => {
  const para = "宋小雨的肩膀突然抖了一下，像是被什么烫到，左腕上的红绳勒出一道红印。";
  const raw = [
    "# 第二十三章 摊牌",
    "",
    para,
    "",
    "“你胡说什么？”她声音发颤。\uFFFD\uFFFD",
    "",
    para,
    "",
    para,
    "",
    "（本章完）",
  ].join("\n");
  const out = cleanChapterText(raw);
  assert.equal(out.includes("\uFFFD"), false);
  assert.equal(out.includes("第二十三章"), false, "标题行应被去掉");
  assert.equal(out.includes("本章完"), false);
  assert.equal(out.split(para).length - 1, 1);
  assert.ok(out.includes("你胡说什么"));
});

test("stripMetaMarkers：去掉系统面板里的稿务编号", async () => {
  const { stripMetaMarkers } = await import("../src/core/chapters/sanitize.ts");
  assert.equal(stripMetaMarkers("【任务「揭露毒保姆」完成确认（第72章）：积分+1500】"), "【任务「揭露毒保姆」完成确认：积分+1500】");
  assert.equal(stripMetaMarkers("【新主线任务（第6卷）：29天内夺回专利】"), "【新主线任务：29天内夺回专利】");
  // 中文数字的「第一章」放行（可能是正文引用），只清阿拉伯数字与稿务指代
  assert.equal(stripMetaMarkers("她翻开第一章，纸角卷了。"), "她翻开第一章，纸角卷了。");
  assert.equal(stripMetaMarkers("本章她没说话。"), "她没说话。");
  // 「上一章/下一章」改写成「之前/之后」，不能删成病句
  assert.equal(stripMetaMarkers("和上一章假妹妹眼里的标记一样。"), "和之前假妹妹眼里的标记一样。");
  assert.equal(stripMetaMarkers("【当前积分：1000（上一章结算）+1500。】"), "【当前积分：1000（之前结算）+1500。】");
});

test("sanitizeChapterText：字符清洗与去重组合生效", () => {
  const para = "林晚把债务协议副本拍在桌上，纸角压住那杯没动过的柠檬水。";
  const out = sanitizeChapterText([para, "", "\uFFFD\uFFFD她抬头。", "", para].join("\n"));
  assert.equal(out.includes("\uFFFD"), false);
  assert.equal(out.split(para).length - 1, 1);
  assert.ok(out.includes("她抬头。"));
});

test("近似去重：只差标点的复读也算同一行（实测面板行「【当前积分：1300】」刷 10 次）", () => {
  const a = "【当前积分：1300】";
  const b = "当前积分1300";
  const raw = [a, "", a, "", b, "", "林晚没回头，手指按在门把上停了两秒。"].join("\n");
  const out = dedupeNearRepeatedParagraphs(raw);
  assert.equal(compareCount(out, "当前积分1300"), 1, "三种写法应只剩一次");
  assert.ok(out.includes("林晚没回头"));
});

test("短句喊话连环复读：靠连续 run 折叠，不靠近似判重（保住正常对话）", () => {
  const shout = "“追！”男人喊。";
  const raw = [shout, "", shout, "", shout, "", shout, "", "林晚拐进巷子，把外套反穿。"].join("\n");
  const out = collapseRepeatedShortLines(raw);
  assert.equal(out.split(shout).length - 1, 1);
  assert.ok(out.includes("林晚拐进巷子"));
});

test("近似去重：短句重复属于修辞，不动", () => {
  const raw = ["“不。”", "", "“不。”", "", "……"].join("\n");
  assert.equal(dedupeNearRepeatedParagraphs(raw), raw);
});

test("短行刷屏折叠：面板行连刷只留一次，隔段的呼应不受影响", () => {
  const panel = "【当前积分：1300】";
  const raw = [panel, "", panel, "", panel, "", "她盯着面板没说话。", "", panel].join("\n");
  const out = collapseRepeatedShortLines(raw);
  assert.equal(compareCount(out, "当前积分1300"), 2, "连续三行折叠成一行，隔段的那次保留");
  assert.ok(out.includes("她盯着面板没说话。"));
});

test("段内成环句：同一段绕回原句只留第一次", () => {
  const s = "林晚把U盘插进电脑，屏幕跳出一个加密文件夹。";
  const raw = `${s}她先看了眼门，又低头看屏幕。${s}然后她把文件拖进回收站。${s}`;
  const out = dedupeSentenceLoops(raw);
  assert.equal(out.split(s).length - 1, 1);
  assert.ok(out.includes("然后她把文件拖进回收站"));
});

test("countNearDuplicateParagraphs：数出只差标点的副本", () => {
  const raw = ["【当前积分：1300】", "当前积分1300", "【当前积分：1300】"].join("\n");
  assert.equal(countNearDuplicateParagraphs(raw), 2);
});

function compareCount(text: string, key: string): number {
  return text.split("\n").filter((line) => line.replace(/[\s\p{P}\p{S}]/gu, "") === key).length;
}

test("半角双引号成对换成中文引号", () => {
  assert.equal(normalizeStraightQuotes('他说："走吧。"'), '他说：“走吧。”');
});

test("半角引号落单时最后一个按开引号处理，其余文字不动", () => {
  assert.equal(normalizeStraightQuotes('他说："走吧。'), '他说：“走吧。');
});

test("sanitizeChapterText 会把整章的半角引号一起换掉", () => {
  assert.equal(sanitizeChapterText('"姐！"她说。'), '“姐！”她说。');
});

test("合并同段变体：同一情景改写三遍只留最长的一份（实测第 44 章快递点那段刷 5 次）", () => {
  const short = "她攥着三个实名举报信封冲进快递点，小伙子抬头问寄到省里啥件。";
  const mid = "她攥着三个实名举报信封冲进快递点，小伙子抬头问寄到省里啥件。她把信封递过去说举报材料实名的。";
  const full =
    "她攥着三个实名举报信封冲进快递点，小伙子抬头问寄到省里啥件。她把信封递过去说举报材料实名的。小伙子敲键盘说三份每份十二块一共三十六。";
  const raw = [short, mid, full].join("\n\n");
  const out = collapseNearDuplicateParagraphs(raw);
  assert.equal(out, full);
});

test("合并同段变体：正常呼应段落不动（只共享一句不算变体）", () => {
  const raw = [
    "她把笔记本塞进旧布包，摸出原主那台破华为手机，揣进外套内侧的口袋。",
    "她推开门，走廊里的声控灯亮了一下又灭了，风从窗户缝里挤进来。",
  ].join("\n\n");
  assert.equal(collapseNearDuplicateParagraphs(raw), raw);
});

test("countNearDuplicateVariants：数出被合并掉的变体段", () => {
  const raw = [
    "她靠在灰砖墙上，指节掐进掌心，手机屏幕还亮着联盟催归队的红字。林晚走过去，左手腕的灵魂印记烫得像贴了烧红的瓷片。",
    "她靠在灰砖墙上，指节掐进掌心，手机屏幕还亮着联盟催归队的红字。林晚走过去，左手腕的灵魂印记烫得像贴了烧红的瓷片。别的人都撤了，只剩她一个人。",
  ].join("\n\n");
  assert.equal(countNearDuplicateVariants(raw), 1);
});

test("合并同段变体：幂等，跑第二遍不再改动", () => {
  const what = "她攥着三个实名举报信封冲进快递点，小伙子抬头问寄到省里啥件。她把信封递过去说举报材料实名的。";
  const more = what + "小伙子敲键盘说三份每份十二块一共三十六。";
  const once = collapseNearDuplicateParagraphs([what, more].join("\n\n"));
  assert.equal(collapseNearDuplicateParagraphs(once), once);
});

test("跨段重复句：同一长句在本章只留第一次", () => {
  const reused = "她用棉签蘸了碘伏，慢慢涂在小雨脚踝的勒痕上。";
  const raw = [
    `屏幕亮起来，是王秀兰的短信，没有表情符号。${reused}`,
    "林晚的手顿了。",
    `屏幕亮得发白，还是王秀兰的短信。${reused}`,
  ].join("\n\n");
  const out = dedupeRepeatedSentences(raw);
  assert.equal(out.split(reused).length - 1, 1);
  assert.ok(out.includes("屏幕亮起来，是王秀兰的短信"));
  assert.ok(out.includes("屏幕亮得发白，还是王秀兰的短信"));
});

test("跨段重复句：14 字以下的短句不动（「不。」这类是刻意呼应）", () => {
  const raw = ["“走不走？”", "“不走。”", "她转身。", "“不走。”"].join("\n\n");
  assert.equal(dedupeRepeatedSentences(raw), raw);
});

test("跨段重复句：删完会留下空段就整段保留", () => {
  const line = "她把铜钥匙插进锁孔转了三圈，门开了，里面是房产证和黑色笔记本。";
  const raw = [line, line].join("\n\n");
  assert.equal(dedupeRepeatedSentences(raw), raw);
});

test("dedupeRepeatedSentences 幂等", () => {
  const line = "她把三个信封一个个递过去，小伙子抬头看了她一眼，把信封塞进抽屉里。";
  const raw = [`第一段。${line}`, `第二段。${line}`].join("\n\n");
  const once = dedupeRepeatedSentences(raw);
  assert.equal(dedupeRepeatedSentences(once), once);
});

test("countRepeatedSentences：只数多出来的字数", () => {
  const line = "她把铜钥匙插进锁孔转了三圈，门开了，里面是房产证和黑色笔记本。";
  const raw = [line, line].join("\n\n");
  assert.equal(countRepeatedSentences(raw), line.replace(/[\s\p{P}\p{S}]/gu, "").length);
  assert.equal(countRepeatedSentences("干干净净的一段话，没有重复。"), 0);
});
