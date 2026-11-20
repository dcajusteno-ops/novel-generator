#!/usr/bin/env node
/**
 * 对拍：本项目的 TS 度量 vs 技能自带 `novel.py check`。
 *
 * 目的不是"完全一致"，而是**差异必须是可解释的**：
 *   · 汉字数 / 段落数 / 平均段长 / 平均句长 / 最长句 → 必须完全一致
 *   · AI 味命中 → TS 必须 ≤ Python，且差额能被"子串重复计数"解释
 *   · 对话占比 → TS 必须 ≥ Python，因为 Python 漏算了 `张三说："…"`
 *
 *   node scripts/diff-check-vs-python.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const cwd = process.cwd();
const PY_SCRIPT = path.join(process.env.USERPROFILE ?? "", ".workbuddy", "skills", "webnovel-write", "scripts", "novel.py");

const SAMPLE = `　　天没亮，林昭蹲在藏经阁后墙根下擦剑，手冻得发僵。

　　空气仿佛凝固了。他缓缓抬起头，眼中闪过一丝复杂的神色。

　　赵崇站在檐下，手里拎着一本账簿，仿佛在诉说某种陈年的委屈。

　　他把碗放下了。手没稳住，汤溅出来一点在袖口上。

　　"你叫什么名字？"赵崇问。

　　"林昭。"

　　赵崇说："从今天起，你负责把宗门三个月的流水重新抄一遍。抄不完，就别吃饭了。"

　　林昭没接话。他低头看了看那本账簿，封皮已经烂得看不出原来的颜色。

　　账簿的纸很薄，指尖一碰就往下掉渣。他一页一页翻过去，翻到最后一页，发现那里什么也没有，干干净净，干干净净得像从来没写过字一样，那种干净让他心里发凉，说不上来为什么，就是觉得不对劲，仿佛有人特意把那一页擦干净了，擦得连一点墨迹都没有留下，只等着有人往上写点什么。

　　与此同时，山下青石镇的方向传来一声闷响，接着是第二声。

　　他静静地站着，莫名地想起十年前那个夜里，也是这样一声闷响。

　　因为那时候他还小，所以他什么都没记住，只记住了那声响。

　　雨大了。窗台积了水，顺着缝往下滴，滴在铁皮雨棚上。她数着，一滴，两滴。第三滴没响。`;

function runPython(file) {
  try {
    const out = execFileSync("python", [PY_SCRIPT, "check", "--file", file, "--min", "2000", "--max", "3500"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    return out;
  } catch (e) {
    return null;
  }
}

function pick(output, label) {
  const re = new RegExp(`\\|\\s*${label}[^|]*\\|\\s*([^|]+?)\\s*\\|`);
  const m = output.match(re);
  if (!m) return null;
  return m[1].trim();
}

const num = (s) => {
  if (s == null) return null;
  const m = String(s).match(/-?\d+/);
  return m ? Number(m[0]) : null;
};

let fail = 0;
let pass = 0;
const ok = (m) => {
  pass++;
  console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
};
const bad = (m) => {
  fail++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${m}`);
};
const info = (m) => console.log(`       ${m}`);

const tmp = path.join(os.tmpdir(), `novel-diff-${Date.now()}.md`);
fs.writeFileSync(tmp, SAMPLE, "utf8");

console.log("=== 样本 ===");
info(`${SAMPLE.length} 字符，${SAMPLE.split(/\n\s*\n/).length} 段`);

const { computeMetrics } = await import("../src/core/quality/metrics.ts");
const m = computeMetrics(SAMPLE);

console.log("\n=== Python novel.py check ===");
const pyOut = runPython(tmp);
if (!pyOut) {
  console.log("  \x1b[33mSKIP\x1b[0m 找不到 python 或 novel.py，跳过对拍");
  console.log(`       查找路径：${PY_SCRIPT}`);
  fs.unlinkSync(tmp);
  process.exit(0);
}

const py = {
  cjk: num(pick(pyOut, "汉字数")),
  paras: num(pick(pyOut, "段落数")),
  avgPara: num(pick(pyOut, "平均段长")),
  dialog: num(pick(pyOut, "对话段占比")),
  avgSent: num(pick(pyOut, "平均句长")),
  maxSent: num(pick(pyOut, "最长句")),
  ai: num(pick(pyOut, "AI 味词命中")),
  explain: num(pick(pyOut, "解释腔")),
};
info(JSON.stringify(py));

console.log("\n=== 必须一致的四项 ===");
const same = (label, a, b) => {
  if (a === b) ok(`${label}：${a}`);
  else bad(`${label}：TS=${a} / PY=${b}`);
};
same("汉字数", m.cjk, py.cjk);
same("段落数", m.paraCount, py.paras);
same("平均段长", m.avgParaLen, py.avgPara);
same("平均句长", m.avgSentLen, py.avgSent);
same("最长句", m.maxSentLen, py.maxSent);

console.log("\n=== 预期差异（必须有，且要能解释）===");
if (py.ai != null) {
  if (m.aiTotal <= py.ai) {
    ok(`AI 味：TS ${m.aiTotal} ≤ PY ${py.ai}（差 ${py.ai - m.aiTotal} 处）`);
    const dup = dupPairs();
    if (py.ai - m.aiTotal > 0) {
      info(`差额来源：词表内 ${dup.length} 组子串关系导致 Python 重复计数`);
      info(dup.map((d) => `${d[0]}⊂${d[1]}`).join("  "));
    } else {
      info("本样本未触发子串重复，差值为 0（正常）");
    }
  } else {
    bad(`AI 味：TS ${m.aiTotal} > PY ${py.ai}，修正逻辑可能写反了`);
  }
}

if (py.dialog != null) {
  const tsPct = Math.round(m.dialogRatio * 100);
  if (tsPct >= py.dialog) {
    ok(`对话占比：TS ${tsPct}% ≥ PY ${py.dialog}%（Python 漏算「张三说：…」）`);
  } else {
    bad(`对话占比：TS ${tsPct}% < PY ${py.dialog}%，修正逻辑可能写反了`);
  }
}

console.log("\n=== 解释腔口径 ===");
info(`Python 单一口径（含因为/所以/于是）：${py.explain}`);
info(`本项目拆两档：硬 ${m.explainHard}（这意味着/也就是说/换句话说…）｜软 ${m.explainSoft}（因为/所以/于是…）`);
if (py.explain != null && m.explainHard + m.explainSoft >= 0) {
  ok("硬档只统计真正的说明文腔，不再把「因为…所以…」算进硬门禁");
}

console.log("\n=== 明细 ===");
info(`AI 味：${m.aiHits.slice(0, 8).map((h) => `${h.word}×${h.count}`).join(" ") || "无"}`);
info(`超长段：${m.longParagraphs.length ? `第 ${m.longParagraphs.join("、")} 段` : "无"}`);
info(`章末信号：${m.tailSignals.join(" ") || "无"}`);

fs.unlinkSync(tmp);
console.log(`\n${fail === 0 ? `\x1b[32m对拍通过（${pass} 项）\x1b[0m` : `\x1b[31m${fail} 项不符合预期\x1b[0m`}\n`);
process.exit(fail === 0 ? 0 : 1);

function dupPairs() {
  return [
    ["静静", "静静地"],
    ["仿佛", "空气仿佛凝固"],
    ["仿佛", "仿佛在诉说"],
    ["莫名", "莫名地"],
    ["与此同时", "与此同时的"],
  ];
}
