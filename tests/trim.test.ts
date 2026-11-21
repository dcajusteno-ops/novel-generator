import test from "node:test";
import assert from "node:assert/strict";
import { pruneParagraphs } from "../src/core/chapters/trim.ts";
import { tokenizeNumbers } from "../src/core/audit/numericEdit.ts";
import { countCjk } from "../src/core/quality/metrics.ts";

function nums(text: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokenizeNumbers(text)) m.set(String(t.value), (m.get(String(t.value)) ?? 0) + 1);
  return m;
}

const DESC = "会议室的暖气开得很足，玻璃上蒙着一层薄雾，窗外的城市灯火被水汽晕开，像一片模糊的金色".repeat(2);

function chapter(extra = ""): string {
  const paras = [
    "沈昭推门进去，所有人的目光都落在她身上。",
    "“沈小姐，你迟到了。”顾衍之抬了抬下巴。",
    DESC,
    "她把U盘放在桌上，屏幕亮起来，账户流水一页页滚下去。",
    DESC,
    "“三月十七日，你在授权书上签了字。”沈昭说。",
    "顾衍之的笑僵了一下，手指在桌面上敲了两下。",
    DESC,
    "系统弹窗：【线索：顾家老宅二楼禁室。】",
    DESC,
    "“没有别的了。”她合上电脑。",
    extra,
    "沈昭站起来，往门口走。",
    "“沈昭。”顾衍之在背后叫住她，“你会后悔的。”",
  ];
  return paras.filter(Boolean).join("\n\n");
}

test("删段兜底：只删可替换的描写，保留数字/专名/末段", () => {
  const text = chapter().replace("“沈昭。”顾衍之在背后叫住她，“你会后悔的。”", `${DESC}\n\n${DESC}\n\n“沈昭。”顾衍之在背后叫住她，“你会后悔的。”`);
  const before = countCjk(text);
  const out = pruneParagraphs(text, nums(text), ["沈昭", "顾衍之", "U盘"], 400, Math.round(before * 0.8), Math.round(before * 0.9));
  assert.ok(out, "应当能删到区间内");
  assert.ok(out!.removed >= 1);
  const after = countCjk(out!.text);
  assert.ok(after <= Math.round(before * 0.9));
  for (const n of nums(text).keys()) assert.ok(out!.text.includes(n), `数字 ${n} 不应丢失`);
  assert.ok(out!.text.includes("沈昭"));
  assert.ok(out!.text.trim().endsWith("”"));
  assert.ok(out!.removed <= 12);
});

test("删段兜底：删不够就不动（返回 null，绝不切句子）", () => {
  const text = chapter("“那一百二十万，我已经捐了。”");
  const out = pruneParagraphs(text, nums(text), ["沈昭"], 2000, 2100, 2200);
  assert.equal(out, null);
});

test("删段兜底：结尾带 markdown 强调符号也算收束，不会因此拒绝压缩", () => {
  const text = chapter().replace(
    "“沈昭。”顾衍之在背后叫住她，“你会后悔的。”",
    "**“沈昭。”顾衍之在背后叫住她，“你会后悔的。”**",
  );
  const before = countCjk(text);
  const minOk = Math.round(before * 0.7);
  const out = pruneParagraphs(text, nums(text), ["沈昭", "顾衍之"], minOk, Math.round(before * 0.85), Math.round(before * 0.9));
  assert.ok(out, "结尾的 ** 不应被当成未收束（若为 null，检查删后数字/专名是否丢失）");
  assert.ok(countCjk(out!.text) <= Math.round(before * 0.9));
});
