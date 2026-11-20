#!/usr/bin/env node
/**
 * 截图工具：起 dev server → 用 Chrome 无头截指定路由 → 关服务。
 *   node scripts/shot.mjs <route> <out.png> [宽] [高]
 * 例：node scripts/shot.mjs /projects/xxx/overview shot-overview.png 1440 1200
 *
 * ⚠ Git Bash 会把以 / 开头的参数当成路径转换掉，必须加 MSYS_NO_PATHCONV=1：
 *   MSYS_NO_PATHCONV=1 node scripts/shot.mjs /projects/xxx shot.png
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const route = process.argv[2] ?? "/";
const out = process.argv[3] ?? "shot.png";
const width = Number(process.argv[4] ?? 1440);
const height = Number(process.argv[5] ?? 1100);
const PORT = Number(process.env.PORT ?? 3220);
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = spawn(process.execPath, [path.join(cwd, "node_modules/next/dist/bin/next"), "dev", "-p", String(PORT)], {
  cwd,
  env: { ...process.env, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
srv.stdout.on("data", (d) => (log += d));
srv.stderr.on("data", (d) => (log += d));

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

  const userDataDir = path.join(cwd, ".chrome-tmp");
  await new Promise((resolve) => {
    const p = spawn(CHROME, [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--force-device-scale-factor=1",
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      "--virtual-time-budget=7000",
      `--screenshot=${path.join(cwd, out)}`,
      BASE + route,
    ], { stdio: "ignore" });
    p.on("exit", resolve);
    setTimeout(() => {
      try {
        p.kill();
      } catch {
        /* ignore */
      }
      resolve();
    }, 40_000);
  });

  const okFile = fs.existsSync(path.join(cwd, out));
  console.log(okFile ? `shot → ${out}` : "截图失败");
  process.exitCode = okFile ? 0 : 1;
} catch (e) {
  console.log("ERR", e.message);
  console.log(log.slice(-900));
  process.exitCode = 1;
} finally {
  srv.kill();
  await sleep(300);
  try {
    srv.kill("SIGKILL");
  } catch {
    /* ignore */
  }
}
