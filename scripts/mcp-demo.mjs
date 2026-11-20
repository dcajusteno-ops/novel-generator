#!/usr/bin/env node
/**
 * MCP 实战演练：像外部 agent 那样，逐个调用工具并把真实返回打印出来。
 *   node scripts/mcp-demo.mjs
 *
 * 与 mcp-check 的区别：那个是断言，这个是**给人看的对话记录**。
 */
import path from "node:path";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cwd = process.cwd();
const dbPath = path.join(cwd, "data", "novel.db");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(cwd, "src/mcp/server.ts")],
  cwd,
  env: { ...process.env, NOVEL_ROOT: cwd, NOVEL_DB: dbPath },
});
const client = new Client({ name: "novel-demo", version: "1.0.0" });

function clip(v, depth = 0) {
  if (typeof v === "string") return v.length > 90 ? `${v.slice(0, 90)}…（${v.length} 字）` : v;
  if (Array.isArray(v)) {
    if (v.length === 0) return [];
    const shown = v.slice(0, 4).map((x) => clip(x, depth + 1));
    return v.length > 4 ? [...shown, `…共 ${v.length} 条`] : shown;
  }
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = depth > 3 ? "…" : clip(val, depth + 1);
    return o;
  }
  return v;
}

const GATE_MARK = { pass: "\x1b[32m✓\x1b[0m", fail: "\x1b[31m✕\x1b[0m", skipped: "\x1b[90m–\x1b[0m" };

/** 门禁表单独排版，比 JSON 里挤成一团有用得多 */
function printGates(gates) {
  if (!Array.isArray(gates)) return;
  for (const g of gates) {
    const mark = GATE_MARK[g.status] ?? "?";
    const lvl = g.status === "fail" && g.level === "error" ? "\x1b[31m必须改\x1b[0m" : g.status === "fail" ? "\x1b[33m建议改\x1b[0m" : "";
    console.log(`      ${mark} ${String(g.name).padEnd(10, "　")} ${String(g.value).padEnd(22)} ${lvl}`);
    if (g.status === "fail" && g.detail) console.log(`        \x1b[90m${g.detail}\x1b[0m`);
  }
}

let step = 0;
async function call(name, args = {}, { keep = false } = {}) {
  step++;
  console.log(`\n\x1b[36m▸ [${step}] ${name}\x1b[0m  ${JSON.stringify(args)}`);
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  const body = keep ? data : clip(data);
  console.log(`\x1b[90m  ← ${res.isError ? "isError " : ""}\x1b[0m${JSON.stringify(body, null, 1).replace(/\n\s*/g, " ").slice(0, 1100)}`);
  return { data, isError: Boolean(res.isError) };
}

const SAMPLE = `　　他一脚踹开门，屋里三个人同时抬头。
　　“你叫什么名字？”坐在中间的那个问。
　　“林昭。”
　　“哪个林，哪个昭？”
　　“林是杂役的林，昭是账簿上那个昭。”
　　那人笑了一下，把手里那本账簿翻到最后一页，推过来。
　　林昭低头看。那一页干干净净，什么都没有。
　　“看清楚了？”那人说，“你什么都没看见。”
　　林昭没吭声。他知道自己看见了——就在刚才，那一页上浮出过一行血字，写着他的名字，写着三天后的日子。`;

try {
  console.log("═".repeat(70));
  console.log(" 把 novel-generator 当成一个陌生 agent 来用：从零建书 → 查 → 写 → 验 → 导");
  console.log("═".repeat(70));

  await client.connect(transport);

  await call("novel_ping");

  const created = await call("novel_create_project", {
    title: "残卷记账人",
    channel: "男频",
    genre: "玄幻",
    subGenre: "升级流",
    targetChapters: 60,
    chapterWords: 2300,
    premise: "一个被逐出宗门的杂役，靠一本残破账簿记下了所有人的命，包括自己的。",
    protagonist: {
      archetype: "废柴逆袭",
      flaw: "太护短，为了不相干的人能把自己搭进去",
      want: "三日内凑齐妹妹的药钱",
      bottomLine: "不拿女人和孩子做筹码",
    },
    goldenFinger: { type: "relic", name: "残卷账簿" },
    hooks: ["扮猪吃虎", "智斗"],
    mustHave: ["宗门", "账房"],
    avoid: ["重生", "后宫"],
  });

  const pid = created.data.projectId;
  await call("novel_list_projects");

  await call("novel_generate_stage", { projectId: pid, stage: "overview" });

  const chk = await call("novel_check_chapter", { text: SAMPLE, projectId: pid, chapterIdx: 1 });
  if (chk.data?.gates) {
    console.log(`\n\x1b[90m  12 条门禁逐项（判定 ${chk.data.verdict}）：\x1b[0m`);
    printGates(chk.data.gates);
    console.log("\x1b[90m  注：这段只有 146 字，字数必然不达标；看其余 11 条才是重点。\x1b[0m");
  }

  await call("novel_update_chapter", { projectId: pid, chapterIdx: 1, content: SAMPLE });

  await call("novel_get_chapter", { projectId: pid, chapterIdx: 1 });

  await call("novel_export", { projectId: pid, format: "md" });
  const bundle = await call("novel_export", { projectId: pid, format: "skill-bundle" });
  if (bundle.data?.path && fs.existsSync(bundle.data.path)) {
    console.log(`\n\x1b[32m  导出目录内容：\x1b[0m`);
    for (const f of bundle.data.files ?? []) console.log(`    ${f}`);
  }

  await client.close();
  console.log("\n" + "═".repeat(70));
  console.log(" 结束。上面每一条都是真实的 MCP 往返，不是模拟。");
  console.log("═".repeat(70) + "\n");
} catch (e) {
  console.error("演练中断：", e.message);
  try {
    await client.close();
  } catch {
    /* ignore */
  }
  process.exit(1);
}
