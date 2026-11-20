#!/usr/bin/env node
/**
 * 把两个写作技能「内置」进项目：
 *   1. 复制 references 原文到 src/core/skills/assets/（只读资产）
 *   2. 按 H2 切块，生成 sections.json（stage 按小节取用，避免整篇塞进 prompt）
 *   3. 写 SOURCE.md 记录来源与 sha256（可追溯、可增量更新）
 *
 *   node scripts/build-skills-index.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const cwd = process.cwd();
const SKILLS_ROOT = process.env.SKILLS_ROOT ?? path.join(process.env.USERPROFILE ?? "", ".workbuddy", "skills");
const OUT_DIR = path.join(cwd, "src", "core", "skills");
const ASSET_DIR = path.join(OUT_DIR, "assets");

const SOURCES = [
  {
    skill: "webnovel-write",
    files: [
      "references/craft.md",
      "references/deslop.md",
      "references/quality-gates.md",
      "references/pipeline-long.md",
      "references/market.md",
    ],
  },
  {
    skill: "novel-writing",
    files: ["references/style-guide.md"],
  },
];

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

/** 按 H2 切块；第一个 H2 之前的内容归入 "preamble" */
function splitSections(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let cur = { title: "preamble", level: 0, lines: [] };
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (cur.lines.length) out.push(cur);
      cur = { title: m[1].trim(), level: 2, lines: [line] };
    } else {
      cur.lines.push(line);
    }
  }
  if (cur.lines.length) out.push(cur);
  return out
    .map((s) => ({ title: s.title, text: s.lines.join("\n").trim() }))
    .filter((s) => s.text.replace(/^##.*$/gm, "").trim().length > 0);
}

const TAGS = [
  ["视角", ["视角", "pov"]],
  ["场景", ["场景"]],
  ["show", ["show", "tell", "证据"]],
  ["对话", ["对话"]],
  ["动作", ["动作", "打斗"]],
  ["节奏", ["节奏", "句长"]],
  ["钩子", ["钩子", "悬念", "断章"]],
  ["爽点", ["爽点", "打脸", "追读"]],
  ["黄金三章", ["黄金三章"]],
  ["单章", ["单章", "章结构"]],
  ["卷", ["卷结构", "卷"]],
  ["AI味", ["AI", "副词", "解释腔", "总结句", "比喻", "句式"]],
  ["去AI味", ["改写流程", "去 AI"]],
  ["质检", ["门禁", "rubric", "体检"]],
  ["毒点", ["毒点"]],
  ["平台", ["平台", "题材", "书名", "简介"]],
  ["文风", ["文风", "叙事语气", "声线", "禁忌词"]],
  ["档案", ["通用规则", "句式偏好"]],
];

function autoTags(title) {
  const hits = [];
  for (const [tag, keys] of TAGS) {
    if (keys.some((k) => title.toLowerCase().includes(k.toLowerCase()))) hits.push(tag);
  }
  return hits;
}

const manifest = [];
const sourceLines = [
  "# 内置技能资产来源",
  "",
  "> 由 `scripts/build-skills-index.mjs` 生成，请勿手改。本文件用于追溯与增量更新。",
  "",
  `生成时间：${new Date().toISOString()}`,
  "",
  "| 技能 | 文件 | 字符数 | sha256(前16) | H2 小节数 |",
  "|---|---|---|---|---|",
];

let totalSections = 0;

for (const src of SOURCES) {
  const root = path.join(SKILLS_ROOT, src.skill);
  if (!fs.existsSync(root)) {
    console.error(`!! 技能目录不存在，跳过：${root}`);
    continue;
  }
  ensureDir(path.join(ASSET_DIR, src.skill));

  for (const rel of src.files) {
    const from = path.join(root, rel);
    if (!fs.existsSync(from)) {
      console.error(`!! 缺少文件：${from}`);
      continue;
    }
    const buf = fs.readFileSync(from);
    const base = path.basename(rel, ".md");
    const to = path.join(ASSET_DIR, src.skill, `${base}.md`);
    fs.writeFileSync(to, buf);

    const text = buf.toString("utf8");
    const sections = splitSections(text);
    sections.forEach((s, i) => {
      const id = `${base}.${i + 1}`;
      manifest.push({
        id,
        skill: src.skill,
        file: `${base}.md`,
        title: s.title,
        chars: s.text.length,
        tags: autoTags(s.title),
        text: s.text,
      });
    });
    totalSections += sections.length;

    sourceLines.push(
      `| ${src.skill} | ${rel} | ${text.length} | \`${sha(buf)}\` | ${sections.length} |`,
    );
    console.log(`  ${src.skill}/${base}.md  →  ${sections.length} 节 / ${text.length} 字`);
  }
}

ensureDir(OUT_DIR);
fs.writeFileSync(path.join(OUT_DIR, "sections.json"), JSON.stringify(manifest, null, 2), "utf8");
fs.writeFileSync(path.join(OUT_DIR, "SOURCE.md"), sourceLines.join("\n") + "\n", "utf8");

// 预算体检：任何单节超过 900 字就提示（单节应该是可独立注入的最小单位）
const fat = manifest.filter((s) => s.chars > 900);
console.log(`\n共 ${manifest.length} 节（${totalSections} 个 H2）`);
if (fat.length) {
  console.log(`较长的节（>900 字，注意预算）：`);
  for (const s of fat) console.log(`  ${s.id.padEnd(12)} ${String(s.chars).padStart(5)} 字  ${s.title}`);
}
console.log(`\n已写入：src/core/skills/sections.json`);
