#!/usr/bin/env node
/** 编辑器链路检查：建项目 → 注入开篇方案 → 确认 → 章纲占位 → 手写保存 → 版本与状态流转 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const cwd = process.cwd(), PORT = 3217, BASE = `http://127.0.0.1:${PORT}`;
// 独立测试库：验收脚本绝不碰 data/novel.db
const dbPath = path.join(cwd, "data", "test-editor.db");
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
let pass = 0, failN = 0;
const ok = m => { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${m}`) };
const bad = m => { failN++; console.log(`  \x1b[31mFAIL\x1b[0m ${m}`) };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const srv = spawn(process.execPath, [path.join(cwd, "node_modules/next/dist/bin/next"), "dev", "-p", String(PORT)], {
  cwd,
  env: { ...process.env, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1", NOVEL_DB: dbPath },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = ""; srv.stdout.on("data", d => log += d); srv.stderr.on("data", d => log += d);

const api = async (p, init) => {
  const res = await fetch(BASE + p, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const t = await res.text(); let j = null; try { j = JSON.parse(t) } catch {}
  return { status: res.status, json: j, text: t };
};

try {
  for (let i = 0; i < 80; i++) { try { const r = await fetch(BASE + "/", { signal: AbortSignal.timeout(6000) }); if (r.status < 500) break } catch {} await sleep(1200) }

  const c = await api("/api/projects", { method: "POST", body: JSON.stringify({ title: "编辑器测试" }) });
  const pid = c.json?.data?.id; if (!pid) throw new Error("建项目失败 " + c.text);
  await api(`/api/projects/${pid}/brief`, { method: "PATCH", body: JSON.stringify({ step: 6, channel: "男频", genre: "玄幻", subGenre: "升级流", targetChapters: 60, chapterWords: 2300, protagonistSeed: { archetype: "废柴逆袭" }, gfPreference: { type: "relic" }, hookPreference: ["打脸"] }) });
  await api(`/api/projects/${pid}/brief/confirm`, { method: "POST" });

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  const t = Date.now();
  db.prepare(`INSERT INTO opening_plan (id, project_id, revision, status, contract_json, hook_chain_json, validation_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run("p-editor", pid, 1, "draft",
      JSON.stringify({ coreConflict: "他必须三天内查出账簿的秘密", gfReveal: { chapter: 1, mode: "血写名字", firstEffect: "看见死期", cost: "失明半刻" }, firstPayoff: { chapter: 2, type: "小胜" }, stakes: "妹妹的药钱", protagonistDecision: "写下名字", forbidden: ["景物开篇"], wordBudget: [2400, 2500, 2500] }),
      JSON.stringify([1,2,3].map(i => ({ idx: i, hookType: i===1?"反常识画面":i===2?"门被推开":"身份揭穿一半", hookText: `第${i}章末悬念` }))),
      "[]", t, t);
  const ins = db.prepare(`INSERT INTO opening_beat (id,plan_id,project_id,chapter_idx,ord,beat_type,goal,conflict,info_gain,emotion,word_budget,cast_json,foreshadow_ops_json,must_hit_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const i of [1,2,3]) for (let o=1;o<=3;o++) ins.run(`b-${i}-${o}`,"p-editor",pid,i,o,o===1?"hook":o===2?"payoff":"cliff",`第${i}章第${o}拍`,"阻力",null,null,800,JSON.stringify(["林昭"]),"[]",JSON.stringify([`必达${o}`]));
  db.close();

  const cf = await api(`/api/projects/${pid}/opening/plan/confirm`, { method: "POST" });
  if (cf.json?.ok) ok("开篇方案确认"); else bad("确认失败 " + cf.text.slice(0,200));

  const g1 = await api(`/api/projects/${pid}/chapters/1`);
  if (g1.json?.ok && g1.json.data.chapter === null && g1.json.data.outline) ok("第1章：无正文但有章纲");
  else bad("章节初始态异常 " + g1.text.slice(0,200));

  const op = await api(`/api/projects/${pid}/opening`);
  if (op.json?.ok && Array.isArray(op.json.data.chapters) && "canon" in op.json.data) ok("开篇接口返回三章状态与契约状态");
  else bad("开篇接口缺少 chapters/canon " + op.text.slice(0,200));

  const text = "他一脚踹开门，屋里的人全站起来了。\n\n“你叫什么名字？”赵崇问。\n\n“林昭。”\n\n赵崇说：“从今天起，你负责把宗门三个月的流水重新抄一遍。抄不完，就别吃饭了。”\n\n他低头看了看那本账簿，封皮已经烂得看不出原来的颜色。\n\n翻开最后一页，上面只有一行字：林昭，三日后，死于剑下。";
  const p1 = await api(`/api/projects/${pid}/chapters/1`, { method: "PATCH", body: JSON.stringify({ content: text }) });
  if (p1.json?.ok && p1.json.data.version === 1) ok(`手写保存成功，版本 v${p1.json.data.version}（新建章）`);
  else bad("保存失败 " + p1.text.slice(0,200));

  const g2 = await api(`/api/projects/${pid}/chapters/1`);
  if (g2.json?.data?.chapter?.status === "needs_review") ok("保存后状态置 needs_review");
  else bad(`状态异常：${g2.json?.data?.chapter?.status}`);
  if (g2.json?.data?.outline?.status === "needs_resync") ok("正文变更后章纲置 needs_resync（漂移检测）");
  else bad(`章纲状态异常：${g2.json?.data?.outline?.status}`);

  const pg = await fetch(`${BASE}/projects/${pid}/chapters/1`);
  const html = await pg.text();
  if (pg.status === 200 && html.includes("质量门禁") && html.includes("上下文")) ok("编辑器页面渲染正常（质量 / 上下文 双页签）");
  else bad(`页面异常 ${pg.status}`);

  const cx = await api(`/api/projects/${pid}/chapters/1/context`);
  if (cx.json?.ok && cx.json.data.segments.length >= 6 && cx.json.data.estTokens > 0 && Array.isArray(cx.json.data.missing))
    ok(`上下文预览：${cx.json.data.segments.length} 段 / 约 ${cx.json.data.estTokens} tokens`);
  else bad("上下文预览接口异常 " + cx.text.slice(0,200));

  const qc = await api("/api/quality/check", { method: "POST", body: JSON.stringify({ text, projectId: pid, chapterIdx: 1 }) });
  if (qc.json?.ok && qc.json.data.gate.results.length === 12) ok(`质检：${qc.json.data.summary}`);
  else bad("质检接口异常");

  const del = await api(`/api/projects/${pid}`, { method: "DELETE" });
  const gone = await api(`/api/projects/${pid}/hub`);
  if (del.json?.ok && gone.status === 404) ok("删除项目：接口成功且项目已不可访问");
  else bad(`删除项目异常 ${del.status}/${gone.status}`);
} catch (e) {
  console.log("!! 异常", e.message); console.log(log.slice(-1200)); failN++;
} finally {
  srv.kill(); await sleep(300); try { srv.kill("SIGKILL") } catch {}
  for (const suffix of ["", "-wal", "-shm"]) { try { fs.rmSync(dbPath + suffix, { force: true }) } catch {} }
  console.log(`\n${failN === 0 ? `\x1b[32m全部通过（${pass} 项）\x1b[0m` : `\x1b[31m${failN} 项失败\x1b[0m`}\n`);
  process.exit(failN === 0 ? 0 : 1);
}
