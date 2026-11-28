import { strict as assert } from "node:assert";
import test from "node:test";
import { countRealTerms, sanitizeRealia } from "../src/core/chapters/realia.ts";
import { sanitizeChapterText } from "../src/core/chapters/sanitize.ts";

test("sanitizeRealia：手机品牌换成代称", () => {
  assert.equal(sanitizeRealia("她把破华为手机掏出来"), "她把破玄枢手机掏出来");
  assert.equal(sanitizeRealia("攥着发烫的华为手机"), "攥着发烫的玄枢手机");
  assert.equal(sanitizeRealia("那台旧三星加密文件夹"), "那台旧曜辰加密文件夹");
});

test("sanitizeRealia：聊天软件换成音近代称", () => {
  assert.equal(sanitizeRealia("“明月，看微信。”"), "“明月，看雁信。”");
  assert.equal(sanitizeRealia("给宋明月发微信"), "给宋明月发雁信");
  assert.equal(sanitizeRealia("她加了林晚微信"), "她加了林晚雁信");
  assert.equal(sanitizeRealia("微信上发了一条"), "雁信上发了一条");
  assert.equal(sanitizeRealia("微信转账记录"), "雁信转账记录");
});

test("sanitizeRealia：平台与网络服务", () => {
  assert.equal(sanitizeRealia("正趴在桌上刷抖音"), "正趴在桌上刷回声");
  assert.equal(sanitizeRealia("印着“京东物流”的纸箱"), "印着“京畿速运”的纸箱");
  assert.equal(sanitizeRealia("传你妈百度云"), "传你妈问津云");
  assert.equal(sanitizeRealia("片场WiFi肯定被断了"), "片场无线网肯定被断了");
  assert.equal(sanitizeRealia("三张B站截图"), "三张弹幕岛截图");
  assert.equal(sanitizeRealia("上微博热搜"), "上蜚声热搜");
  assert.equal(sanitizeRealia("挂在淘宝上卖"), "挂在万宝阁上卖");
});

test("sanitizeRealia：拟声词「滴滴」不误伤", () => {
  assert.equal(sanitizeRealia("对讲机突然“滴滴”响了两声"), "对讲机突然“滴滴”响了两声");
  assert.equal(sanitizeRealia("离这里十二公里，滴滴二十分钟"), "离这里十二公里，轻辙二十分钟");
});

test("sanitizeRealia：没有专名时原样返回", () => {
  const t = "林晚把账本合上，指腹上的墨迹还没干。";
  assert.equal(sanitizeRealia(t), t);
});

test("countRealTerms：命中计数与标签", () => {
  const r = countRealTerms("她用华为手机看微信，又在淘宝下单。");
  assert.equal(r.count, 3);
  assert.deepEqual([...r.tags].sort(), ["电商平台", "手机品牌", "社交平台"].sort());
});

test("sanitizeChapterText 会在清洗链路里把现实专名换成代称", () => {
  const out = sanitizeChapterText("她摸出破华为手机，点开微信，刷了两条抖音。");
  assert.ok(out.includes("玄枢"));
  assert.ok(out.includes("雁信"));
  assert.ok(out.includes("回声"));
  assert.ok(!out.includes("华为"));
  assert.ok(!out.includes("微信"));
  assert.ok(!out.includes("抖音"));
});

test("sanitizeRealia：国家、组织与星球换成架空代称", () => {
  assert.equal(sanitizeRealia("他刚从日本回来"), "他刚从樱花国回来");
  assert.equal(sanitizeRealia("中国和美国在联合国会议上碰面"), "华国和鹰国在万国联盟会议上碰面");
  assert.equal(sanitizeRealia("联合国安理会通过决议"), "万国联盟安理会通过决议");
  assert.equal(sanitizeRealia("她抬头看地球，旁边挂着火星"), "她抬头看蓝星，旁边挂着荧惑");
});
