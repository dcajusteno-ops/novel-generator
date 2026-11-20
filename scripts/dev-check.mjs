#!/usr/bin/env node
/**
 * 单进程自检：起 dev server → 轮询就绪 → 抓首页 → 断言关键内容 → kill。
 * 不这么做的话，后台服务会被 shell 的 SIGTERM 连带杀掉。
 *
 *   node scripts/dev-check.mjs
 */
import { spawn } from "node:child_process";
import path from "node:path";

const cwd = process.cwd();
const PORT = Number(process.env.PORT ?? 3210);
const URL = `http://127.0.0.1:${PORT}/`;

const child = spawn(process.execPath, [path.join(cwd, "node_modules/next/dist/bin/next"), "dev", "-p", String(PORT)], {
  cwd,
  env: { ...process.env, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});

let log = "";
child.stdout.on("data", (d) => (log += d.toString()));
child.stderr.on("data", (d) => (log += d.toString()));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady(timeoutMs = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(URL, { signal: AbortSignal.timeout(8000) });
      if (res.status < 500) return res;
    } catch {
      /* not yet */
    }
    await sleep(1200);
  }
  throw new Error(`服务在 ${timeoutMs}ms 内未就绪\n---\n${log.slice(-3000)}`);
}

let code = 1;
try {
  console.log(`启动 next dev :${PORT} …`);
  const res = await waitReady();
  const html = await res.text();
  console.log(`HTTP ${res.status}  ${html.length} bytes`);

  const must = ["长篇生成器", "环境状态", "SQLite"];
  const missing = must.filter((m) => !html.includes(m));
  if (missing.length) {
    console.log(`!! 首页缺少内容：${missing.join(", ")}`);
    console.log(html.slice(0, 600));
    code = 1;
  } else {
    console.log("首页渲染正常，关键内容齐全");
    code = 0;
  }

  if (/Error:|Module not found|Cannot find module/.test(log)) {
    console.log("!! 服务端日志出现错误：");
    console.log(log.slice(-2500));
    code = 1;
  }
} catch (e) {
  console.log("!! 失败：", e.message);
  code = 1;
} finally {
  child.kill();
  await sleep(400);
  try {
    child.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  process.exit(code);
}
