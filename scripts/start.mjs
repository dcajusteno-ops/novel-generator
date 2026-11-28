#!/usr/bin/env node
/**
 * 一键启动：检查 Node / 依赖 / 端口 → 构建（生产模式，首次或源码变更时）→ 启动 Next → 就绪后自动打开浏览器。
 *
 * 默认是「生产模式」：只在源码变化后的第一次启动时构建一次（约 30–60 秒），
 * 之后每次双击都是秒开，切换页面也不再等 webpack 逐页编译。
 * 开发时改代码需要热更新，用 --dev（见下）。
 *
 * 用法：
 *   node scripts/start.mjs
 *   node scripts/start.mjs --port=3211
 *   node scripts/start.mjs --dev         # 开发模式（next dev，带热更新；页面切换会慢几秒，仅开发用）
 *   node scripts/start.mjs --clean       # 清掉 .next 再启动（白屏/ChunkLoadError 时用）
 *   node scripts/start.mjs --no-open     # 不自动打开浏览器
 *
 * Windows 用户直接双击根目录的 start.bat 即可（开发模式：双击 start-dev.bat）。
 */
import { spawn, spawnSync } from "node:child_process";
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
const DEV = args.includes("--dev");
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

// 4. 构建产物是否过期：.next/BUILD_ID 比源码旧就要重新构建
const BUILD_INPUT_FILES = [
  "next.config.ts",
  "next.config.mjs",
  "next.config.js",
  "tsconfig.json",
  "postcss.config.mjs",
  "postcss.config.js",
  "tailwind.config.ts",
  "tailwind.config.js",
  "package.json",
  "next-env.d.ts",
];
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", "data", "logs", ".chrome-tmp", ".chrome-tmp2"]);

/** 返回 src/ 下（以及配置文件里）最新的修改时间和对应文件名。 */
function newestSource() {
  let newest = 0;
  let name = "";
  const consider = (file, mtimeMs) => {
    if (mtimeMs > newest) {
      newest = mtimeMs;
      name = file;
    }
  };
  for (const f of BUILD_INPUT_FILES) {
    const p = path.join(ROOT, f);
    try {
      consider(f, fs.statSync(p).mtimeMs);
    } catch {
      /* 文件不存在就跳过 */
    }
  }
  const stack = [path.join(ROOT, "src")];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(p);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        consider(path.relative(ROOT, p), fs.statSync(p).mtimeMs);
      } catch {
        /* 读不到就跳过 */
      }
    }
  }
  return { newest, name };
}

/** 需要构建时返回原因；不需要返回 null。 */
function buildReason() {
  if (!fs.existsSync(path.join(ROOT, ".next", "BUILD_ID"))) return "还没有构建产物";
  let builtAt = 0;
  try {
    builtAt = fs.statSync(path.join(ROOT, ".next", "BUILD_ID")).mtimeMs;
  } catch {
    return "读取构建信息失败";
  }
  const { newest, name } = newestSource();
  if (newest > builtAt) return `源码有改动（${name}）`;
  return null;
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

/** 同步跑一次构建，失败直接退出。 */
function runBuild(reason) {
  log(`需要重新构建（${reason}），大约 30–60 秒，请稍等…`);
  const code = spawnSync(process.execPath, [nextBin, "build"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, FORCE_COLOR: "1", NEXT_TELEMETRY_DISABLED: "1" },
  });
  if (code.status !== 0) {
    die(`构建失败（exit ${code.status}）。可以先运行 npm run build 看具体报错。`);
  }
  log("构建完成。");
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

  if (DEV) {
    log(`启动 Next dev（端口 ${PORT}，开发模式，页面切换较慢）…`);
  } else {
    const reason = buildReason();
    if (reason) runBuild(reason);
    else log("构建产物是最新的，跳过构建。");
    log(`启动 Next 生产服务（端口 ${PORT}）…`);
  }

  const child = spawn(process.execPath, [nextBin, DEV ? "dev" : "start", "-p", String(PORT)], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, FORCE_COLOR: "1", NEXT_TELEMETRY_DISABLED: "1" },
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

  // 停止：Windows 上给子进程发 signal 就是强杀（TerminateProcess），会把「退出前停任务」的逻辑跳过。
  // 同一个控制台的子进程本来就会一起收到 Ctrl+C / 关窗口事件，自己会优雅退出；
  // 这里先等它把后台任务收尾，超时才强杀。
  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    log("正在停止…（进行中的后台任务会被标记为已中断）");
    if (process.platform !== "win32") child.kill(signal);
    setTimeout(() => {
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
      process.exit(0);
    }, 6000).unref();
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}
