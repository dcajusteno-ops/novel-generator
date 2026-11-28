/**
 * Next 服务启动钩子（每个 Node.js 服务进程启动时执行一次）。
 *
 * 目的：停掉服务时，别把正在跑的后台任务留成「运行中」的幽灵行。
 * 之前 Ctrl+C / 关窗口会直接结束进程，任务行永远停在 running，阶段也一直显示运行中，
 * 只能等心跳超时（90 秒）被清理。现在退出前先把任务掐掉并立刻落库。
 */
export async function register() {
  // 只在 Node.js runtime 里挂钩子（edge runtime 没有进程信号）
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { shutdownJobs } = await import("@/core/jobs/runner");

  let stopping = false;
  const onExit = () => {
    if (stopping) return;
    stopping = true;
    try {
      const n = shutdownJobs("服务已停止，任务已中断");
      if (n > 0) console.log(`[shutdown] 已停止 ${n} 个未完成的后台任务`);
    } catch (err) {
      console.error("[shutdown] 停止后台任务失败", err);
    }
  };

  // prependListener：必须抢在 Next 自己的信号处理（会直接 process.exit）之前执行
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.prependListener(sig, onExit);
  }
}
