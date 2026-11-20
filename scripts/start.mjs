#!/usr/bin/env node
/**
 * 一键启动：检查 Node / 依赖 / 端口 → 启动 Next dev → 就绪后自动打开浏览器。
 *
 * 用法：
 *   node scripts/start.mjs
 *   node scripts/start.mjs --port=3211
 *   node scripts/start.mjs --clean       # 清掉 .next 再启动（白屏/ChunkLoadError 时用）
 *   node scripts/start.mjs --no-open     # 不自动打开浏览器
 *
 * Windows 用户直接双击根目录的 start.bat 即可。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import http from "node:http";

const ROOT = process.cwd();
const args = process.argv.slice(2);

function arg(name, fallback) {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : fallback;
}

const PORT = Math.max(1, Math.min(65535, Number(arg("--port", "3210")) || 3210));
const OPEN = !args.includes("--no-open");
const CLEAN = args.includes("--clean");
const URL = `http://127.0.0.1:${PORT}`;

function log(msg) {
  console.log(`\x1b[36m[启动]\x1b[0m ${msg}`);
}
function warn(msg) {
  console.log(`\x1b[33m[提示]\x1b[0m ${msg}`);
}
function die(msg) {
  console.error(`\x1b[31m[启动失败]\x1b[0m ${msg}`);
  process.exit(1);
}

// 1. Node 版本：node:sqlite 需要 22.5+
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  die(`需要 Node.js 22.5 或更高版本（当前 ${process.version}）。请到 https://nodejs.org/ 安装 LTS。`);
}

// 2. 依赖
const nextBin = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
if (!fs.existsSync(nextBin)) {
  log("没有找到依赖，先安装（首次可能需要几分钟）…");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const lock = fs.existsSync(path.join(ROOT, "package-lock.json"));
  const child = spawn(npm, [lock ? "ci" : "install"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  child.on("exit", (code) => {
    if (code !== 0) die(`依赖安装失败（exit ${code}）。可以先手动运行 npm install。`);
    start();
  });
} else {
  start();
}

// 3. 可选清理 .next
function maybeClean() {
  if (!CLEAN) return;
  log("清理 .next 缓存…");
  fs.rmSync(path.join(ROOT, ".next"), { recursive: true, force: true });
}

async function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (v) => {
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(800);
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

async function httpReady(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    warn(`自动打开浏览器失败，请手动访问 ${url}`);
  }
}

async function start() {
  maybeClean();

  // 端口已有服务：直接打开，不重复启动
  if (await portInUse(PORT)) {
    if (await httpReady(URL)) {
      log(`端口 ${PORT} 已有本项目在运行，直接打开 ${URL}`);
      if (OPEN) openBrowser(URL);
      process.exit(0);
    }
    die(`端口 ${PORT} 被其他程序占用。请关掉占用程序，或运行 node scripts/start.mjs --port=3211`);
  }

  log(`启动 Next dev（端口 ${PORT}）…`);
  const child = spawn(process.execPath, [nextBin, "dev", "-p", String(PORT)], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, FORCE_COLOR: "1" },
  });

  let opened = false;
  const poll = setInterval(async () => {
    if (opened) return;
    if (await httpReady(URL)) {
      opened = true;
      log(`已就绪：${URL}`);
      if (OPEN) openBrowser(URL);
      else log("已跳过自动打开浏览器（--no-open）");
    }
  }, 500);

  const timeout = setTimeout(() => {
    if (!opened) warn("等待就绪超过 60 秒，请检查上方 Next 日志。");
  }, 60_000);

  child.on("exit", (code, signal) => {
    clearInterval(poll);
    clearTimeout(timeout);
    if (signal === "SIGINT") {
      log("已停止。");
      process.exit(0);
    }
    process.exit(code ?? 0);
  });

  const stop = () => {
    if (!child.killed) child.kill("SIGINT");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
