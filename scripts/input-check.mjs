#!/usr/bin/env node
/**
 * 输入框吞字回归测试：在向导第 6 步真实输入中文 + 顿号 + 逗号，检查一个字都不丢。
 *   node scripts/input-check.mjs
 *
 * 用 CDP 直接操作浏览器，不靠猜测组件逻辑。
 */
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

const cwd = process.cwd();
const PORT = 3222;
const BASE = `http://127.0.0.1:${PORT}`;
const DBG = 9333;
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 造一个停在第 6 步的项目
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(path.join(cwd, "data", "novel.db"));
const t = Date.now();
const pid = "input-check-project";
db.prepare("DELETE FROM project WHERE id = ?").run(pid);
db.prepare(
  `INSERT INTO project (id,title,channel,genre,status,phase,target_chapters,chapter_words,created_at,updated_at)
   VALUES (?,?,?,?,'writing','setup',60,2300,?,?)`,
).run(pid, "输入测试", "男频", "玄幻", t, t);
db.prepare(
  `INSERT INTO project_brief (project_id,step,status,channel,genre,sub_genre,tone,scale,target_chapters,chapter_words,commercial_intensity,protagonist_seed_json,gf_preference_json,hook_preference_json,must_have_json,avoid_json,revision,created_at,updated_at)
   VALUES (?,6,'draft','男频','玄幻','升级流','terse','serial',60,2300,'strong',?,?,?,?,?,0,?,?)`,
).run(pid, "{}", "{}", "[]", "[]", "[]", t, t);
db.close();

for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(BASE + "/", { signal: AbortSignal.timeout(8000) });
    if (r.status < 500) break;
  } catch {
    /* not ready */
  }
  await sleep(1500);
}

const chrome = spawn(CHROME, [
  "--headless=new",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  `--user-data-dir=${path.join(cwd, ".chrome-input-test")}`,
  `--remote-debugging-port=${DBG}`,
  "--window-size=1440,1000",
  `${BASE}/projects/new?id=${pid}`,
], { stdio: "ignore" });

let ws;
let msgId = 0;
const pending = new Map();

function send(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }
    }, 15000);
  });
}

async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result?.value;
}

let fail = 0;
const ok = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const bad = (m) => {
  fail++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${m}`);
};

try {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json();
      target = list.find((x) => x.type === "page" && x.url.includes("/projects/new"));
    } catch {
      /* wait */
    }
    if (!target) await sleep(500);
  }
  if (!target) throw new Error("找不到浏览器标签页");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };

  await send("Runtime.enable");
  await send("Page.enable");

  // 等 hydration 完成
  for (let i = 0; i < 30; i++) {
    const ready = await evaluate(`!!document.querySelector('#must')`);
    if (ready) break;
    await sleep(500);
  }

  const SAMPLE = "师门，账房、一个姓陈的师兄，藏经阁";
  await evaluate(`(()=>{const e=document.querySelector('#must');e.focus();e.setSelectionRange(0,0);return true})()`);
  await send("Input.insertText", { text: SAMPLE });
  await sleep(300);

  const got = await evaluate(`document.querySelector('#must').value`);
  if (got === SAMPLE) ok(`中文 + 全角逗号 + 顿号逐字输入无损（${got}）`);
  else bad(`吞字！期望「${SAMPLE}」，实际「${got}」`);

  // 光标位置：在中间插入，验证不会被重写到末尾
  await evaluate(`(()=>{const e=document.querySelector('#must');e.focus();e.setSelectionRange(2,2);return true})()`);
  await send("Input.insertText", { text: "XX" });
  await sleep(200);
  const mid = await evaluate(`document.querySelector('#must').value`);
  const expectedMid = SAMPLE.slice(0, 2) + "XX" + SAMPLE.slice(2);
  if (mid === expectedMid) ok(`中间插入不跳光标（${mid}）`);
  else bad(`光标跳转！期望「${expectedMid}」，实际「${mid}」`);

  // 失焦后应写入数组，并保留全部 4 项
  await evaluate(`document.querySelector('#must').blur()`);
  await sleep(300);
  const saved = await evaluate(`document.querySelector('#must').value`);
  if (saved === mid) ok(`失焦后原样保留（没有被 join/split 重排）`);
  else bad(`失焦后内容变了：${saved}`);

  await ws.close();
} catch (e) {
  bad(`异常：${e.message}`);
  try {
    await ws?.close();
  } catch {
    /* ignore */
  }
} finally {
  chrome.kill("SIGKILL");
  const d = new DatabaseSync(path.join(cwd, "data", "novel.db"));
  d.prepare("DELETE FROM project WHERE id = ?").run(pid);
  d.close();
  console.log(fail === 0 ? "\n\x1b[32m输入测试通过\x1b[0m\n" : `\n\x1b[31m${fail} 项失败\x1b[0m\n`);
  process.exit(fail === 0 ? 0 : 1);
}
