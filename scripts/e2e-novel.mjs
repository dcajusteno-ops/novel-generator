/**
 * v0.0.5 端到端验收：从立项到正文、检测、人工意见修复。
 * 用法：node scripts/e2e-novel.mjs
 * 结果写入 data/e2e.log（同时打印）。
 */
import fs from "node:fs";

const BASE = process.env.BASE ?? "http://127.0.0.1:3210";
const logFile = "data/e2e.log";
fs.writeFileSync(logFile, "");
const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`;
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

async function snapshot(projectId) {
  const d = await call("GET", `/api/projects/${projectId}/tasks`);
  const all = [...(d.active ?? []), ...(d.recent ?? [])];
  return new Set(all.map((x) => x.id));
}

async function waitTask(projectId, stages, before = new Set(), limit = 1800) {
  for (let i = 0; i < limit; i++) {
    const d = await call("GET", `/api/projects/${projectId}/tasks`);
    const all = [...(d.active ?? []), ...(d.recent ?? [])].filter((x) => !before.has(x.id));
    const failed = all.find((x) => stages.includes(x.stage) && x.status === "failed");
    if (failed) throw new Error(`任务失败（${failed.stage}）：${failed.progress?.message ?? ""}`);
    const t = all.find((x) => stages.includes(x.stage) && (x.status === "running" || x.status === "queued"));
    const done = all.find((x) => stages.includes(x.stage) && x.status === "done");
    if (!t && done) return done;
    if (!t && !done) return null;
    if (t?.progress?.message) log(`  任务：${t.progress.message}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error("等待任务超时");
}

async function main() {
  const title = `验收短篇：${new Date().toISOString().slice(5, 16)}`;
  const created = await call("POST", "/api/projects", {
    title,
    channel: "女频",
    genre: "幻言",
    subGenre: "快穿",
    targetChapters: 8,
    chapterWords: 1500,
  });
  const id = created.id;
  log("项目已建", id, title);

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
  log("立项已确认");

  await call("POST", `/api/projects/${id}/overview`, { onlyMissing: true });
  log("总览 13 块已生成");

  // 提交要求每块 confirmed；个别块生成失败（content=null）就先重生成，再确认
  let blocks = (await call("GET", `/api/projects/${id}/overview`)).state?.blocks ?? [];
  for (const b of blocks.filter((x) => !x.content)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await call("POST", `/api/projects/${id}/overview/blocks/${b.key}/regen`, {});
        log(`块 ${b.key} 已重新生成`);
        break;
      } catch (e) {
        log(`块 ${b.key} 重生成失败（${attempt + 1}/2）：${e.message.slice(0, 120)}`);
      }
    }
  }
  blocks = (await call("GET", `/api/projects/${id}/overview`)).state?.blocks ?? [];
  for (const b of blocks) {
    try {
      await call("PATCH", `/api/projects/${id}/overview/blocks/${b.key}`, {
        content: b.content,
        status: "confirmed",
      });
    } catch (e) {
      log(`块 ${b.key} 确认失败：${e.message.slice(0, 160)}`);
    }
  }
  log(`总览 ${blocks.length} 块已确认`);
  await call("POST", `/api/projects/${id}/overview/commit`);
  log("总览已提交");

  await call("POST", `/api/projects/${id}/outline`, {});
  log("全书大纲已生成");

  const outlineState = (await call("GET", `/api/projects/${id}/outline`)).state;
  const volIdx = (outlineState?.volumes ?? []).map((v) => v.idx);
  for (const idx of volIdx) {
    try {
      await call("POST", `/api/projects/${id}/outline/volume/${idx}`, {});
      log(`第 ${idx} 卷卷纲已生成`);
    } catch (e) {
      log(`第 ${idx} 卷跳过：${e.message.slice(0, 120)}`);
    }
  }

  try {
    await call("POST", `/api/projects/${id}/opening/plan`, {});
    log("开篇章纲已生成");
  } catch (e) {
    log("开篇计划失败：", e.message.slice(0, 200));
  }
  await call("POST", `/api/projects/${id}/opening/run`, { chapters: [1, 2, 3] });
  log("1–3 章正文已生成");

  const beforeCO = await snapshot(id);
  await call("POST", `/api/projects/${id}/outline/chapters`, { from: 4, to: 8 });
  await waitTask(id, ["chapter.outline"], beforeCO, 600);
  log("4–8 章章纲已生成");

  const beforeCh = await snapshot(id);
  await call("POST", `/api/projects/${id}/chapters/batch`, { count: 5 });
  await waitTask(id, ["chapter"], beforeCh, 2400);
  log("4–8 章正文已生成");

  const beforeA = await snapshot(id);
  await call("POST", `/api/projects/${id}/audit`, { from: 1, to: 8 });
  const audit = await waitTask(id, ["audit"], beforeA, 2400);
  log("检测完成", audit?.progress?.message ?? "");

  const report = await call("GET", `/api/projects/${id}/audit`);
  const rep = report.report;
  log("报告", { errors: rep?.summary?.errors, warnings: rep?.summary?.warnings, stats: rep?.stats });

  const beforeR = await snapshot(id);
  const note = await call("POST", `/api/projects/${id}/reviews`, {
    chapterIdx: 1,
    instruction: "第 1 章里主角的名字统一写成「阿昭」，叙述和对话都要改。",
  });
  log("意见已定位", { noteId: note.note?.id, matches: note.matches?.length });

  if (note.note?.id) {
    await call("POST", `/api/projects/${id}/reviews/${note.note.id}`, {});
    const t = await waitTask(id, ["review.fix"], beforeR, 600);
    log("意见修复任务", t?.progress?.message ?? "");
    const view = await call("GET", `/api/projects/${id}/reviews?chapter=1`);
    log("意见结果", JSON.stringify(view.notes?.[0]?.matches?.map((m) => ({ ch: m.chapters, status: m.status, note: m.result?.note }))));
  }

  const stats = await call("GET", `/api/projects/${id}/stats`);
  log("统计", { words: stats.totalWords, chapters: stats.writtenChapters });
  log("E2E 完成，项目 ID", id);
}

main().catch((e) => {
  log("E2E 失败：", e.stack ?? e.message);
  process.exitCode = 1;
});
