/**
 * 前端跟进后台任务。
 *
 * 以前这里是一个固定的 30 分钟死循环（1200 × 1.5s），写长章/慢模型时任务明明
 * 还在跑，页面却报「任务超时」，侧栏还显示「生成中」，两边对不上。
 *
 * 现在改成按「心跳/进度新鲜度」判断：
 *  - 任务还在 running/queued 就一直跟，只有连续一段时间完全查不到它才放弃；
 *  - 读到「心跳超时」判死的 failed 先不下结论——那种行是兜底清理的产物，任务进程
 *    可能只是被同步操作/系统挂起卡了一会儿，下一拍心跳会把状态改回 running；
 *  - 真正的失败（异常、取消等）立刻返回；
 *  - 网络抖动容忍多次重试，别一次 fetch 失败就报错。
 */

export interface FollowTask {
  id: string;
  status: string;
  updatedAt?: number;
  error?: { message?: string; reaped?: boolean };
}

export interface WaitTaskOptions {
  /** 轮询间隔，默认 1.5 秒 */
  pollMs?: number;
  /** 完全查不到任务多久后放弃，默认 5 分钟 */
  missingGraceMs?: number;
  /** 读到「心跳超时」判死后再观察多久，等心跳自愈，默认 90 秒 */
  failedGraceMs?: number;
  /** 页面卸载/切页时中断跟进（会抛「已停止跟进任务」，调用方按需忽略） */
  signal?: AbortSignal;
}

interface TaskPayload<T> {
  active: T[];
  recent: T[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitTask<T extends FollowTask>(
  projectId: string,
  taskId: string,
  onTick: (task: T) => void,
  opts: WaitTaskOptions = {},
): Promise<T> {
  const pollMs = opts.pollMs ?? 1500;
  const missingGraceMs = opts.missingGraceMs ?? 5 * 60_000;
  const failedGraceMs = opts.failedGraceMs ?? 90_000;
  const maxFetchFailures = 40;

  // 24 小时绝对上限，只是兜底，正常都由任务状态或查不到进度结束
  const hardStopAt = Date.now() + 24 * 3600_000;
  let last: T | null = null;
  let lastSeenAt = Date.now();
  let fetchFailures = 0;

  for (;;) {
    if (opts.signal?.aborted) throw new Error("已停止跟进任务");
    if (Date.now() > hardStopAt) {
      throw new Error(
        "已经跟了这个任务 24 小时，页面先停止跟进。任务如果还在后台运行，刷新页面可以重新接上。",
      );
    }

    let data: TaskPayload<T> | null = null;
    try {
      const res = await fetch(`/api/projects/${projectId}/tasks`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; data?: TaskPayload<T>; error?: { message?: string } };
      if (!json.ok || !json.data) throw new Error(json.error?.message ?? "读取任务状态失败");
      data = json.data;
      fetchFailures = 0;
    } catch (e) {
      fetchFailures += 1;
      if (fetchFailures >= maxFetchFailures) {
        throw new Error(
          `读取任务状态连续失败：${(e as Error).message}。任务可能仍在后台运行，网络恢复后刷新页面可以重新接上。`,
        );
      }
      await sleep(Math.min(5000, pollMs * fetchFailures));
      continue;
    }

    const t = Date.now();
    const task = [...data.active, ...data.recent].find((x) => x.id === taskId) ?? null;

    if (task) {
      last = task;
      lastSeenAt = t;
      onTick(task);

      if (task.status !== "queued" && task.status !== "running") {
        if (task.status === "failed" && task.error?.reaped) {
          // 心跳超时判死：进程可能只是卡了一下，行上的 updatedAt 还是判死那一刻的；
          // 只要还在观察期内就继续等，心跳恢复会把状态改回 running。
          const staleFor = t - (task.updatedAt ?? lastSeenAt);
          if (staleFor < failedGraceMs) {
            await sleep(pollMs);
            continue;
          }
        }
        return task;
      }
    } else {
      // 刚启动、或 recent 只保留最近 10 条时可能短暂查不到，容忍一会儿
      const since = last?.updatedAt ?? lastSeenAt;
      if (t - since > missingGraceMs) {
        throw new Error(
          `已经 ${Math.round(missingGraceMs / 60000)} 分钟拿不到这个任务的进度了，页面先停止跟进。` +
            "任务如果还在后台运行，刷新页面可以重新接上。",
        );
      }
    }

    await sleep(pollMs);
  }
}
