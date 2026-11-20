#!/usr/bin/env node
/** 中枢状态机检查：卡片状态、依赖锁定、stale 传播（不调模型） */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const PORT = 3219;
const BASE = `http://127.0.0.1:${PORT}`;
// 独立测试库：验收脚本绝不碰 data/novel.db
const dbPath = path.join(cwd, "data", "test-hub.db");
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = spawn(process.execPath, [path.join(cwd, "node_modules/next/dist/bin/next"), "dev", "-p", String(PORT)], {
  cwd,
  env: { ...process.env, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1", NOVEL_DB: dbPath },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
srv.stdout.on("data", (d) => (log += d));
srv.stderr.on("data", (d) => (log += d));

const api = async (p, init) => {
  const res = await fetch(BASE + p, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const t = await res.text();
  let j = null;
  try {
    j = JSON.parse(t);
  } catch {
    /* ignore */
  }
  return { status: res.status, json: j, text: t };
};
const state = (hub, id) => hub?.stages?.find((s) => s.id === id);

try {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(BASE + "/", { signal: AbortSignal.timeout(6000) });
      if (r.status < 500) break;
    } catch {
      /* not ready */
    }
    await sleep(1200);
  }

  const c = await api("/api/projects", { method: "POST", body: JSON.stringify({ title: "中枢测试" }) });
  const pid = c.json?.data?.id;
  if (!pid) throw new Error("建项目失败");

  await api(`/api/projects/${pid}/brief`, {
    method: "PATCH",
    body: JSON.stringify({
      step: 6,
      channel: "男频",
      genre: "玄幻",
      subGenre: "升级流",
      targetChapters: 60,
      chapterWords: 2300,
      commercialIntensity: "strong",
      protagonistSeed: { archetype: "废柴逆袭" },
      gfPreference: { type: "relic" },
      hookPreference: ["打脸"],
    }),
  });
  await api(`/api/projects/${pid}/brief/confirm`, { method: "POST" });

  let hub = (await api(`/api/projects/${pid}/hub`)).json?.data;
  if (state(hub, "brief")?.status === "done") ok("brief = done");
  else bad(`brief 状态 ${state(hub, "brief")?.status}`);
  if (state(hub, "overview")?.status === "ready") ok("overview = ready（依赖已满足）");
  else bad(`overview 状态 ${state(hub, "overview")?.status}`);
  if (state(hub, "outline")?.status === "locked") ok("outline = locked（缺 overview.commit / opening.canon）");
  else bad(`outline 状态 ${state(hub, "outline")?.status}`);
  if (state(hub, "outline")?.blockedBy?.length)
    ok(`锁定原因可点：${state(hub, "outline").blockedBy.map((b) => b.label).join("、")}`);
  else bad("locked 卡没有 blockedBy 说明");

  const { DatabaseSync } = await import("node:sqlite");
  const t = Date.now();
  {
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO overview_draft (id, project_id, revision, status, brief_revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
    ).run("d1", pid, 1, "committed", 1, t, t);
    const keys = [
      "title", "blurb", "selling_point", "logline", "main_arc", "world", "power_system",
      "factions", "protagonist", "supporting", "golden_finger", "opening_hook", "pacing",
    ];
    const insB = db.prepare(
      `INSERT INTO overview_block (id,draft_id,project_id,block_key,ord,content_json,status,gen_revision,field_hash_json,edited_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,1,'{}','ai',?,?)`,
    );
    keys.forEach((k, i) => insB.run(`b${i}`, "d1", pid, k, i, "{}", "confirmed", t, t));
    db.prepare(
      `INSERT INTO overview_commit (id, project_id, draft_id, revision, block_versions_json, materialized_json, created_at) VALUES (?,?,?,?,?,'{}',?)`,
    ).run("oc1", pid, "d1", 1, "{}", t);
    db.close();
  }

  hub = (await api(`/api/projects/${pid}/hub`)).json?.data;
  if (state(hub, "overview")?.status === "done") ok("overview = done（13 块已提交）");
  else bad(`overview 状态 ${state(hub, "overview")?.status}`);
  if (state(hub, "opening.plan")?.status === "ready") ok("opening.plan = ready（解锁）");
  else bad(`opening.plan 状态 ${state(hub, "opening.plan")?.status}`);
  if (state(hub, "opening.draft")?.status === "locked") ok("opening.draft = locked（方案未确认）");
  else bad(`opening.draft 状态 ${state(hub, "opening.draft")?.status}`);

  {
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO opening_plan (id, project_id, revision, status, contract_json, hook_chain_json, validation_json, confirmed_at, created_at, updated_at) VALUES (?,?,1,'confirmed','{}','[]','[]',?,?,?)`,
    ).run("p1", pid, t, t, t);
    db.close();
  }

  hub = (await api(`/api/projects/${pid}/hub`)).json?.data;
  if (state(hub, "opening.plan")?.status === "done") ok("opening.plan = done");
  else bad(`opening.plan 状态 ${state(hub, "opening.plan")?.status}`);
  if (state(hub, "opening.draft")?.status === "ready") ok("opening.draft = ready（可以写前三章）");
  else bad(`opening.draft 状态 ${state(hub, "opening.draft")?.status}`);

  await api(`/api/projects/${pid}/chapters/1`, {
    method: "PATCH",
    body: JSON.stringify({ content: "他一脚踹开门，屋里的人全站起来了。".repeat(30) }),
  });
  hub = (await api(`/api/projects/${pid}/hub`)).json?.data;
  if (state(hub, "opening.draft")?.status === "needs_review") ok("opening.draft = needs_review（1/3 章）");
  else bad(`写第1章后 opening.draft 状态 ${state(hub, "opening.draft")?.status}`);
  if (state(hub, "opening.canon")?.status === "ready") ok("opening.canon = ready（可抽契约）");
  else bad(`opening.canon 状态 ${state(hub, "opening.canon")?.status}`);

  {
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO opening_canon (id, project_id, revision, payload_json, chapter_count, created_at) VALUES (?,?,1,'{}',1,?)`,
    ).run("canon1", pid, t);
    db.close();
  }
  hub = (await api(`/api/projects/${pid}/hub`)).json?.data;
  if (state(hub, "opening.canon")?.status === "done") ok("opening.canon = done（契约已抽取）");
  else bad(`抽完契约后 opening.canon 状态 ${state(hub, "opening.canon")?.status}`);
  if (state(hub, "outline")?.status === "ready") ok("outline = ready（依赖全部满足）");
  else bad(`outline 状态 ${state(hub, "outline")?.status}`);

  {
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO outline_volume (id,project_id,idx,title,from_chapter,to_chapter,goal,status,created_at,updated_at) VALUES (?,?,1,'第一卷',1,20,'夺回窍穴','draft',?,?)`,
    ).run("v1", pid, t, t);
    db.close();
  }
  const { recordWatchHashes } = await import("../src/core/stages/state.ts");
  {
    const db = new DatabaseSync(dbPath);
    recordWatchHashes(pid, "outline", db);
    db.close();
  }

  hub = (await api(`/api/projects/${pid}/hub`)).json?.data;
  if (state(hub, "outline")?.status === "done") ok("outline = done（1 卷）");
  else bad(`outline 状态 ${state(hub, "outline")?.status}`);
  if (state(hub, "chapter.outline")?.status === "ready") ok("chapter.outline = ready（大纲已就位）");
  else bad(`chapter.outline 状态 ${state(hub, "chapter.outline")?.status}`);

  {
    const db = new DatabaseSync(dbPath);
    db.prepare(`UPDATE overview_commit SET revision = 2, created_at = ? WHERE project_id = ?`).run(t + 1000, pid);
    db.close();
  }
  hub = (await api(`/api/projects/${pid}/hub`)).json?.data;
  if (state(hub, "outline")?.status === "stale")
    ok(`outline = stale（${state(hub, "outline")?.staleReasons?.join("、")}）`);
  else bad(`改总览后 outline 状态 ${state(hub, "outline")?.status}`);

  const pages = [
    [`/projects/${pid}`, "*"],
    [`/projects/${pid}/outline`, "全书大纲"],
    [`/projects/${pid}/chapters`, "章纲"],
  ];
  for (const [p, needle] of pages) {
    const r = await fetch(BASE + p);
    const html = await r.text();
    if (r.status === 200 && !html.includes("Application error") && (needle === "*" || html.includes(needle))) ok(`页面 ${p} 渲染正常`);
    else bad(`页面 ${p} 异常 ${r.status}`);
  }
} catch (e) {
  console.log("!! 异常", e.message);
  console.log(log.slice(-1200));
  failN++;
} finally {
  srv.kill();
  await sleep(300);
  try {
    srv.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(dbPath + suffix, { force: true });
    } catch {
      /* ignore */
    }
  }
  console.log(`\n${failN === 0 ? `\x1b[32m全部通过（${pass} 项）\x1b[0m` : `\x1b[31m${failN} 项失败\x1b[0m`}\n`);
  process.exit(failN === 0 ? 0 : 1);
}
