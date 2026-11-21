/**
 * 从零生成一本 8 章短篇，并在每个阶段记录可量化的指标。
 * 用法：node scripts/e2e-measure.mjs
 * 输出：data/e2e-measure.json（同时打印摘要）
 */
import fs from "node:fs";
import { openDb } from "../src/core/db/driver.ts";

const BASE = process.env.BASE ?? "http://127.0.0.1:3210";
const OUT = "data/e2e-measure.json";
const logFile = "data/e2e-measure.log";
fs.writeFileSync(logFile, "");
const log = (...a) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`;
  fs.appendFileSync(logFile, line + "\n");
  console.log(line);
};

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(1_800_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  if (!res.ok || json.ok === false) {
    throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 400)}`);
  }
  return json.data ?? json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function snapshot(id) {
  const d = await call("GET", `/api/projects/${id}/tasks`);
  const all = [...(d.active ?? []), ...(d.recent ?? [])];
  return new Set(all.map((x) => x.id));
}

async function waitTask(id, stages, before, limit = 1200) {
  for (let i = 0; i < limit; i++) {
    const d = await call("GET", `/api/projects/${id}/tasks`);
    const all = [...(d.active ?? []), ...(d.recent ?? [])].filter((x) => !before.has(x.id));
    const failed = all.find((x) => stages.includes(x.stage) && x.status === "failed");
    if (failed) throw new Error(`任务失败（${failed.stage}）：${failed.progress?.message ?? ""}`);
    const running = all.find((x) => stages.includes(x.stage) && (x.status === "running" || x.status === "queued"));
    const done = all.find((x) => stages.includes(x.stage) && x.status === "done");
    if (!running && done) return done;
    if (!running && !done) return null;
    if (running?.progress?.message) log(`  · ${running.progress.message}`);
    await sleep(5000);
  }
  throw new Error("等待任务超时");
}

async function measureContracts(id) {
  try {
    const d = await call("GET", `/api/projects/${id}/contracts`);
    const rows = d.contracts ?? [];
    const by = { ok: 0, error: 0, stale: 0 };
    const errs = [];
    for (const r of rows) {
      by[r.status] = (by[r.status] ?? 0) + 1;
      for (const e of r.errors ?? []) errs.push(`${r.scope}${r.refIdx != null ? `#${r.refIdx}` : ""}: ${e}`);
    }
    return { total: rows.length, ...by, errors: errs.slice(0, 8) };
  } catch (e) {
    return { error: e.message };
  }
}

async function measureChapters(id) {
  const co = await call("GET", `/api/projects/${id}/outline/chapters`);
  const items = co.state?.items ?? [];
  const gates = {};
  const rows = [];
  for (const it of items) {
    let failed = [];
    try {
      const d = await call("GET", `/api/projects/${id}/chapters/${it.chapterIdx}`);
      const g = d.chapter?.quality?.gates ?? d.quality?.gates ?? [];
      failed = g.filter((x) => x.status === "fail").map((x) => x.key);
      for (const k of failed) gates[k] = (gates[k] ?? 0) + 1;
    } catch {
      /* 未写正文的章跳过 */
    }
    rows.push({
      idx: it.chapterIdx,
      words: it.wordCount,
      status: it.status,
      settle: it.settleStatus ?? null,
      gatesFailed: failed,
    });
  }
  return { rows, gates };
}

async function main() {
  const stamp = new Date().toISOString().slice(5, 16);
  const created = await call("POST", "/api/projects", {
    title: `量化验收：${stamp}`,
    channel: "女频",
    genre: "幻言",
    subGenre: "快穿",
    targetChapters: 8,
    chapterWords: 1500,
  });
  const id = created.id;
  const out = { projectId: id, title: created.title, stages: {}, chapters: [], audit: null, settles: null };
  log("项目已建", id);

  await call("PATCH", `/api/projects/${id}/brief`, {
    channel: "女频",
    genre: "幻言",
    subGenre: "快穿",
    tone: "terse",
    scale: "short",
    targetChapters: 8,
    chapterWords: 1500,
    protagonistSeed: {
      name: "沈昭",
      archetype: "被系统抹去记忆的执行者",
      flaw: "不信任任何人",
      bottomLine: "绝不牺牲无辜者",
      pov: "第三人称限知",
      want: "找回自己被删掉的那段人生",
    },
    gfPreference: { type: "系统", name: "清算系统", style: "冷酷、按积分结算" },
    hookPreference: ["每章一个反转", "代价递增"],
    mustHave: ["积分余额必须逐章可追溯", "系统任务有明确代价"],
    avoid: ["无代价开挂", "配角降智"],
    freeText: "八个副本世界，每个副本结束结算一次积分；主角的记忆碎片随积分解锁。",
  });
  await call("POST", `/api/projects/${id}/brief/confirm`);
  log("立项确认");

  await call("POST", `/api/projects/${id}/overview`, { onlyMissing: true });
  let blocks = (await call("GET", `/api/projects/${id}/overview`)).state?.blocks ?? [];
  const nullKeys = blocks.filter((b) => !b.content).map((b) => b.key);
  out.stages.overview = { blocks: blocks.length, nullOnFirstPass: nullKeys.length };
  for (const key of nullKeys) {
    for (let i = 0; i < 2; i++) {
      try {
        await call("POST", `/api/projects/${id}/overview/blocks/${key}/regen`, {});
        break;
      } catch (e) {
        log(`块 ${key} 重生成失败 ${i + 1}/2：${e.message.slice(0, 120)}`);
      }
    }
  }
  blocks = (await call("GET", `/api/projects/${id}/overview`)).state?.blocks ?? [];
  let confirmed = 0;
  for (const b of blocks) {
    try {
      await call("PATCH", `/api/projects/${id}/overview/blocks/${b.key}`, { content: b.content, status: "confirmed" });
      confirmed++;
    } catch (e) {
      log(`块 ${b.key} 确认失败：${e.message.slice(0, 120)}`);
    }
  }
  await call("POST", `/api/projects/${id}/overview/commit`);
  log(`总览提交：确认 ${confirmed}/${blocks.length}`);
  out.stages.overview.confirmed = confirmed;

  await call("POST", `/api/projects/${id}/outline`, {});
  // 卷骨架偶尔在返回后一拍才落库，轮询几秒再读
  let vols = [];
  for (let i = 0; i < 10 && vols.length === 0; i++) {
    const outline = await call("GET", `/api/projects/${id}/outline`);
    vols = (outline?.outline?.volumes ?? []).map((v) => v.idx);
    if (vols.length === 0) await new Promise((r) => setTimeout(r, 1000));
  }
  out.stages.outline = { volumes: vols.length, bookContract: await measureContracts(id) };
  log("全书大纲完成", { volumes: vols.length });

  const volResults = [];
  for (const idx of vols) {
    try {
      await call("POST", `/api/projects/${id}/outline/volume/${idx}`, {});
      volResults.push({ idx, ok: true });
    } catch (e) {
      volResults.push({ idx, ok: false, error: e.message.slice(0, 120) });
      log(`卷 ${idx} 失败：${e.message.slice(0, 120)}`);
    }
  }
  out.stages.volumes = { results: volResults, contracts: await measureContracts(id) };

  await call("POST", `/api/projects/${id}/opening/plan`, {});
  // 开篇计划要先确认（章纲预算/契约与正文生成都以确认版本为准）
  await call("POST", `/api/projects/${id}/opening/plan/confirm`, {});
  await call("POST", `/api/projects/${id}/opening/run`, { chapters: [1, 2, 3] });
  const health1 = await call("GET", `/api/projects/${id}/health`);
  const ch1 = await measureChapters(id);
  out.stages.opening = { health: health1, chapters: ch1.rows };
  log("开篇 1–3 完成", { words: health1.words, needsReview: health1.needsReview, settle: health1.settle });

  const beforeCO = await snapshot(id);
  await call("POST", `/api/projects/${id}/outline/chapters`, { from: 4, to: 8 });
  await waitTask(id, ["chapter.outline"], beforeCO, 600);
  out.stages.chapterOutlines = { contracts: await measureContracts(id) };
  log("4–8 章纲完成");

  const beforeCh = await snapshot(id);
  await call("POST", `/api/projects/${id}/chapters/batch`, { count: 5 });
  const chTask = await waitTask(id, ["chapter"], beforeCh, 2400);
  const health2 = await call("GET", `/api/projects/${id}/health`);
  const ch2 = await measureChapters(id);
  out.stages.chapters = { task: chTask?.progress?.message ?? "", health: health2, rows: ch2.rows, gates: ch2.gates };
  log("4–8 正文完成", { words: health2.words, needsReview: health2.needsReview, settle: health2.settle, gates: ch2.gates });

  // 批量结算未对平章
  const pending = (await call("GET", `/api/projects/${id}/settle`)).pending ?? [];
  let settleSummary = null;
  if (pending.length) {
    const beforeS = await snapshot(id);
    await call("POST", `/api/projects/${id}/settle`, {});
    const st = await waitTask(id, ["settle.batch"], beforeS, 1200);
    settleSummary = st?.progress?.message ?? "";
  }
  const health3 = await call("GET", `/api/projects/${id}/health`);
  out.settles = { pendingBefore: pending.length, task: settleSummary, health: health3.settle };
  log("结算完成", { pendingBefore: pending.length, task: settleSummary, settle: health3.settle });

  const beforeA = await snapshot(id);
  await call("POST", `/api/projects/${id}/audit`, { from: 1, to: 8 });
  const auditTask = await waitTask(id, ["audit"], beforeA, 2400);
  const rep = (await call("GET", `/api/projects/${id}/audit`)).report;
  const byType = {};
  for (const i of rep?.issues ?? []) byType[i.type] = (byType[i.type] ?? 0) + 1;
  out.audit = {
    task: auditTask?.progress?.message ?? "",
    summary: rep?.summary,
    stats: rep?.stats,
    byType,
    bySource: (rep?.issues ?? []).reduce((m, i) => ((m[i.source] = (m[i.source] ?? 0) + 1), m), {}),
  };
  log("检测完成", out.audit);

  const db = openDb();
  out.llm = {
    calls: db.prepare("SELECT COUNT(*) AS c FROM llm_call_log WHERE project_id = ?").get(id)?.c ?? 0,
    byStage: db.prepare("SELECT stage, COUNT(*) AS c FROM llm_call_log WHERE project_id = ? GROUP BY stage ORDER BY c DESC LIMIT 12").all(id),
  };
  db.close();
  out.healthFinal = health3;
  out.writtenChapters = health3.chapters;
  out.words = health3.words;
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  log("指标已写入", OUT);
}

main().catch((e) => {
  log("失败：", e.stack ?? e.message);
  process.exitCode = 1;
});
