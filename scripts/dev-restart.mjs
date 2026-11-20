#!/usr/bin/env node
/**
 * 一键重启开发服务器：杀掉占用端口的旧进程 → 清 .next 缓存 → 启动。
 *
 *   node scripts/dev-restart.mjs          # 默认 3210
 *   node scripts/dev-restart.mjs 3211
 *   node scripts/dev-restart.mjs --no-clean   # 只重启，不清缓存
 *
 * 什么时候需要它：
 *   · 浏览器报 ChunkLoadError / Loading chunk ... failed
 *   · 页面白屏，但 tsc 和 curl 都正常
 *   · 改了一堆文件之后，dev server 还在跑，HMR 状态已经乱了
 *
 * 根因：next dev 的 chunk 清单是启动时建立的，代码大改后旧清单指向的文件已经不存在，
 * 浏览器请求那些 chunk 就 404。清 .next 让它重新生成即可。
 */
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const args = process.argv.slice(2);
const clean = !args.includes("--no-clean");
const port = Number(args.find((a) => /^\d+$/.test(a)) ?? 3210);

function findPidOnPort(p) {
  try {
    if (process.platform === "win32") {
      const out = execSync(`netstat -ano -p TCP`, { encoding: "utf8" });
      const line = out.split(/\r?\n/).find((l) => l.includes(`:${p} `) && l.includes("LISTENING"));
      if (!line) return null;
      const parts = line.trim().split(/\s+/);
      return Number(parts[parts.length - 1]) || null;
    }
    const out = execSync(`lsof -ti tcp:${p} -sTCP:LISTEN`, { encoding: "utf8" }).trim();
    return out ? Number(out.split("\n")[0]) : null;
  } catch {
    return null;
  }
}

function killPid(pid) {
  try {
    if (process.platform === "win32") execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

const pid = findPidOnPort(port);
if (pid) {
  console.log(`端口 ${port} 被 PID ${pid} 占用，正在停止…`);
  console.log(killPid(pid) ? "  已停止" : "  停止失败（可能权限不足），请手动结束该进程");
  // 等句柄释放
  const t0 = Date.now();
  while (findPidOnPort(port) && Date.now() - t0 < 8000) {
    // busy wait 一小会儿
  }
} else {
  console.log(`端口 ${port} 空闲`);
}

if (clean) {
  const nextDir = path.join(cwd, ".next");
  if (fs.existsSync(nextDir)) {
    fs.rmSync(nextDir, { recursive: true, force: true });
    console.log("已删除 .next 缓存");
  } else {
    console.log(".next 不存在，跳过");
  }
}

console.log("\n启动 dev server…（Ctrl+C 停止）\n");
const child = spawn(process.execPath, [path.join(cwd, "node_modules/next/dist/bin/next"), "dev", "-p", String(port)], {
  cwd,
  stdio: "inherit",
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
});
child.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGINT", () => {
  child.kill("SIGINT");
  setTimeout(() => process.exit(0), 500);
});
