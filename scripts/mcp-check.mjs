#!/usr/bin/env node
/**
 * MCP 通道验收：用官方 SDK 的 client 真连 stdio 服务，逐个调 8 个工具。
 *   node scripts/mcp-check.mjs
 *
 * 不依赖 dev server，也不调模型（生成类工具预期返回"未配置模型"）。
 */
import path from "node:path";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cwd = process.cwd();
let pass = 0;
let failN = 0;
const ok = (m) => {
  pass++;
  console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
};
const bad = (m) => {
  failN++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${m}`);
};

// —— 用独立的测试库，绝不碰 data/novel.db（之前这里 DELETE FROM project，会清空真实作品）——
const { DatabaseSync } = await import("node:sqlite");
const dbPath = path.join(cwd, "data", "mcp-test.db");
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA foreign_keys = ON");
db.exec(fs.readFileSync(path.join(cwd, "src/core/db/schema.sql"), "utf8"));
const t = Date.now();
const PID = "mcp-test-project";
db.prepare(
  `INSERT INTO project (id,title,channel,genre,status,phase,target_chapters,chapter_words,world_digest_v,created_at,updated_at)
   VALUES (?,?,?,?,'writing','body',60,2300,1,?,?)`,
).run(PID, "MCP 测试书", "男频", "玄幻", t, t);
db.prepare(
  `INSERT INTO project_brief (project_id, step, status, channel, genre, sub_genre, scale, target_chapters, chapter_words, commercial_intensity, revision, created_at, updated_at)
   VALUES (?,6,'confirmed','男频','玄幻','升级流','serial',60,2300,'strong',1,?,?)`,
).run(PID, t, t);
db.prepare(
  `INSERT INTO outline_chapter (id,project_id,chapter_idx,volume_idx,source,status,goal,hook_type,hook_text,must_hit_json,word_budget,edited_by,created_at,updated_at)
   VALUES (?,?,1,1,'opening','pending_text','拿到残卷下半部','反常识画面','账簿浮出血字','["写下赵崇的名字"]',2400,'ai',?,?)`,
).run("oc-1", PID, t, t);
const body =
  "他一脚踹开门，屋里的人全站起来了。\n\n“你叫什么名字？”赵崇问。\n\n“林昭。”\n\n".repeat(20) +
  "他翻开最后一页。上面只有一行字：林昭，三日后，死于剑下。";
const cjkCount = (body.match(/[\u4e00-\u9fff]/g) ?? []).length;
db.prepare(
  `INSERT INTO chapter (id,project_id,chapter_idx,title,content,word_count,status,source,current_version,created_at,updated_at)
   VALUES (?,?,1,'残卷',?,?,'draft','manual',1,?,?)`,
).run("ch-1", PID, body, cjkCount, t, t);
db.close();

console.log("=== 连接 MCP stdio 服务 ===");
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(cwd, "src/mcp/server.ts")],
  cwd,
  env: { ...process.env, NOVEL_ROOT: cwd, NOVEL_DB: dbPath, NOVEL_LOG_LEVEL: "warn" },
});

const client = new Client({ name: "novel-mcp-test", version: "1.0.0" });

function parse(res) {
  const text = res?.content?.[0]?.text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

try {
  await client.connect(transport);
  ok("stdio 握手成功");

  const list = await client.listTools();
  if (list.tools.length === 9) ok(`工具数 9：${list.tools.map((x) => x.name).join(", ")}`);
  else bad(`工具数 ${list.tools.length}`);

  const ping = parse(await client.callTool({ name: "novel_ping", arguments: {} }));
  if (ping.ok && ping.dbPath) ok(`novel_ping：v${ping.version}，${ping.projects} 个项目，模型${ping.modelConfigured ? "已" : "未"}配置`);
  else bad(`novel_ping 异常 ${JSON.stringify(ping).slice(0, 200)}`);

  const lp = parse(await client.callTool({ name: "novel_list_projects", arguments: {} }));
  if (lp.ok && lp.count === 1 && lp.items[0].id === PID) ok(`novel_list_projects：${lp.items[0].title}（${lp.items[0].done}/${lp.items[0].total} 完成）`);
  else bad(`novel_list_projects 异常 ${JSON.stringify(lp).slice(0, 200)}`);

  const gc = parse(await client.callTool({ name: "novel_get_chapter", arguments: { projectId: PID, chapterIdx: 1 } }));
  if (gc.ok && gc.chapter && gc.outline?.hookType === "反常识画面")
    ok(`novel_get_chapter：${gc.chapter.word_count} 字，章纲断章=${gc.outline.hookType}`);
  else bad(`novel_get_chapter 异常 ${JSON.stringify(gc).slice(0, 200)}`);

  const cc = parse(
    await client.callTool({ name: "novel_check_chapter", arguments: { projectId: PID, chapterIdx: 1 } }),
  );
  if (cc.ok && cc.gates?.length === 12) ok(`novel_check_chapter：${cc.summary}｜判定 ${cc.verdict}`);
  else bad(`novel_check_chapter 异常 ${JSON.stringify(cc).slice(0, 200)}`);

  const ccText = parse(
    await client.callTool({ name: "novel_check_chapter", arguments: { text: "天亮了，云很淡，风很轻。" } }),
  );
  if (ccText.ok && ccText.verdict === "fail") ok("纯文本体检：景物开篇被判 fail");
  else bad(`纯文本体检异常 ${ccText.verdict}`);

  const up = parse(
    await client.callTool({
      name: "novel_update_chapter",
      arguments: { projectId: PID, chapterIdx: 2, content: "他推开门，屋里没人。可是桌上多了一只碗。".repeat(10) },
    }),
  );
  if (up.ok && up.version === 1) ok(`novel_update_chapter：第 2 章新建 v${up.version}（${up.wordCount} 字）`);
  else bad(`novel_update_chapter 异常 ${JSON.stringify(up).slice(0, 200)}`);

  const ds = await client.callTool({ name: "novel_deslop", arguments: { projectId: PID, chapterIdx: 1 } });
  const dsData = parse(ds);
  if (ds.isError || dsData.ok === false || dsData.changed !== undefined)
    ok(`novel_deslop 正常返回（无模型时如实报错）：${(dsData.error?.message ?? "changed=" + dsData.changed).slice(0, 40)}`);
  else bad("novel_deslop 返回形状异常");

  const gs = await client.callTool({ name: "novel_generate_stage", arguments: { projectId: PID, stage: "outline" } });
  const gsData = parse(gs);
  if (gs.isError && gsData.error?.code) ok(`novel_generate_stage 在依赖/配置不满足时返回 ${gsData.error.code}`);
  else bad(`novel_generate_stage 异常 ${JSON.stringify(gsData).slice(0, 200)}`);

  const ex = parse(await client.callTool({ name: "novel_export", arguments: { projectId: PID, format: "md" } }));
  if (ex.ok && ex.path && fs.existsSync(ex.path)) ok(`novel_export md → ${path.basename(ex.path)}（${ex.chapters} 章）`);
  else bad(`export md 异常 ${JSON.stringify(ex).slice(0, 200)}`);

  const exb = parse(await client.callTool({ name: "novel_export", arguments: { projectId: PID, format: "skill-bundle" } }));
  const need = ["设定/世界观.md", "大纲/卷纲.md", "大纲/章纲.md", "追踪/追踪表.md"];
  const missing = exb.ok ? need.filter((n) => !exb.files.includes(n)) : need;
  if (exb.ok && missing.length === 0) ok(`novel_export skill-bundle：${exb.files.length} 个文件，目录结构符合技能约定`);
  else bad(`skill-bundle 缺文件：${missing.join(", ")}`);

  await client.close();
} catch (e) {
  bad(`连接或调用异常：${e.message}`);
  try {
    await client.close();
  } catch {
    /* ignore */
  }
} finally {
  // 测试库用完即删（保留 data/exports 里的导出产物）
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(dbPath + suffix, { force: true });
    } catch {
      /* ignore */
    }
  }
}

console.log(`\n${failN === 0 ? `\x1b[32m全部通过（${pass} 项）\x1b[0m` : `\x1b[31m${failN} 项失败\x1b[0m`}\n`);
process.exit(failN === 0 ? 0 : 1);
