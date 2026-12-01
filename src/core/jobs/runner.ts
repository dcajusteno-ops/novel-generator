import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";

/**
 * 心跳超过这么久没更新，就认为跑任务的进程已经不在了。
 * 心跳每 10 秒写一次（见 startJob），留 9 个心跳的余量。
 */
export const HEARTBEAT_STALE_MS = 90_000;

export interface JobProgress {
  message?: string;
  /** 当前正在处理的章号 */
  current?: number;
  /** 当前章已写多少字 */
  chars?: number;
  done?: number;
  total?: number;
  /** 整个目标已完成多少章（跨批次累计） */
  overallDone?: number;
  /** 自动巡航的目标章号 */
  target?: number;
  /** 全书当前字数 */
  words?: number;
  /** 全书目标字数（0 表示未设置） */
  wordTarget?: number;
  /** 当前子步骤（写正文 / 摘要 / 状态卡 / 结算），给页面显示「现在到底在干什么」 */
  phase?: string;
  /** 本次运行已耗时（毫秒） */
  elapsedMs?: number;
  /** 按当前速度估算的剩余耗时（毫秒，0 表示算不出来） */
  etaMs?: number;
  /** 修复队列：逐条展示每个修复项的状态 */
  fixQueue?: {
    index: number;
    label: string;
    status: "pending" | "running" | "done" | "failed" | "skipped" | "needsRewrite";
    note?: string;
  }[];
  /** 正文末尾预览，随进度一起落库，跨路由/刷新也能接上 */
  liveText?: string;
}

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface JobView {
  id: string;
  projectId: string;
  stage: string;
  scopeKey: string;
  status: JobStatus;
  progress: JobProgress;
  startedAt: number;
  updatedAt: number;
  /** reaped=true 表示这行是被「心跳超时」兜底判死的，任务进程可能还在跑，页面应多等一拍 */
  error?: { message: string; reaped?: boolean };
  /** 任务完成时的返回值（自动巡航用它暴露 reason，页面才能说清「为什么停了」） */
  result?: unknown;
  /** 仅运行中的任务返回：正文实时末尾，供页面做流式预览 */
  liveText?: string;
}

interface ActiveJob {
  view: JobView;
  controller: AbortController;
  lastPersist: number;
  liveText: string;
}

/** 单进程内的运行中任务表；数据库行是持久化快照 */
const active = new Map<string, ActiveJob>();

/*
 * Next dev 下不同路由各自持有模块实例，DELETE 请求里的 active 表往往看不到
 * POST 启动的任务。取消标记写到 app_config，由任务自己的轮询读取后中断。
 */
const cancelKey = (jobId: string) => `job_cancel:${jobId}`;

function setCancelFlag(jobId: string, db: Db): void {
  try {
    const t = now();
    db.prepare(
      `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(cancelKey(jobId), JSON.stringify({ at: t }), t);
  } catch {
    /* 取消标记写不进去时不阻塞接口 */
  }
}

function hasCancelFlag(jobId: string, db: Db): boolean {
  return Boolean(db.prepare(`SELECT 1 AS x FROM app_config WHERE key = ?`).get(cancelKey(jobId)));
}

function clearCancelFlag(jobId: string, db: Db): void {
  try {
    db.prepare(`DELETE FROM app_config WHERE key = ?`).run(cancelKey(jobId));
  } catch {
    /* ignore */
  }
}

function rowToView(row: {
  id: string;
  project_id: string;
  stage: string;
  scope_key: string;
  status: string;
  progress_json: string | null;
  error_json: string | null;
  result_json?: string | null;
  created_at: number;
  updated_at: number;
}): JobView {
  let progress: JobProgress = {};
  let error: { message: string; reaped?: boolean } | undefined;
  let result: unknown;
  try {
    progress = row.progress_json ? (JSON.parse(row.progress_json) as JobProgress) : {};
  } catch {
    progress = {};
  }
  try {
    result = row.result_json ? (JSON.parse(row.result_json) as unknown) : undefined;
  } catch {
    result = undefined;
  }
  try {
    const parsed = row.error_json
      ? (JSON.parse(row.error_json) as { message?: string; reaped?: boolean })
      : null;
    if (parsed?.message) error = { message: parsed.message, reaped: parsed.reaped === true };
  } catch {
    error = row.error_json ? { message: row.error_json } : undefined;
  }
  return {
    id: row.id,
    projectId: row.project_id,
    stage: row.stage,
    scopeKey: row.scope_key,
    status: row.status as JobStatus,
    progress,
    startedAt: row.created_at,
    updatedAt: row.updated_at,
    error,
    result,
  };
}

export function listJobs(projectId: string, db: Db = ensureMigrated()): { active: JobView[]; recent: JobView[] } {
  // /tasks 是工作区每几秒就会轮询的接口，顺手把残留的「假运行中」行清掉
  reapStaleJobs(db);
  const activeViews = [...active.values()]
    .filter((j) => j.view.projectId === projectId)
    .map((j) => ({ ...j.view, liveText: j.liveText.slice(-3000) }))
    .sort((a, b) => b.startedAt - a.startedAt);

  const rows = db
    .prepare(
      `SELECT id, project_id, stage, scope_key, status, progress_json, error_json, result_json, created_at, updated_at
         FROM generation_task
        WHERE project_id = ?
        ORDER BY created_at DESC
        LIMIT 10`,
    )
    .all(projectId) as unknown as Parameters<typeof rowToView>[0][];

  return {
    active: activeViews,
    recent: rows.filter((r) => !active.has(r.id)).map(rowToView),
  };
}

export function findActiveJob(projectId: string, stage: string): JobView | null {
  for (const j of active.values()) {
    if (j.view.projectId === projectId && j.view.stage === stage) return j.view;
  }
  return null;
}

/**
 * 跨路由的「是否已有任务」判断：内存优先，其次看数据库里心跳还新鲜的行。
 * Next dev 下不同 route 可能各自持有模块实例，不能只信内存。
 */
export function findRunningJob(projectId: string, stage: string, db: Db = ensureMigrated()): JobView | null {
  const hit = findActiveJob(projectId, stage);
  if (hit) return hit;
  const row = db
    .prepare(
      `SELECT id, project_id, stage, scope_key, status, progress_json, error_json, created_at, updated_at
         FROM generation_task
        WHERE project_id = ? AND stage = ? AND status IN ('queued','running')
          AND COALESCE(heartbeat_at, updated_at) >= ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(projectId, stage, now() - HEARTBEAT_STALE_MS) as unknown as Parameters<typeof rowToView>[0] | undefined;
  return row ? rowToView(row) : null;
}

/**
 * 自愈：把心跳已经停了的 queued/running 行判失败。
 * 服务被杀、崩溃、或任务进程意外退出时会留下这种行；不清理的话界面会一直显示「运行中」，
 * 阶段也会被永久锁住。返回清理的行数。
 *
 * 注意两个兜底，避免把「还活着的任务」误判成停止：
 *  - 本进程里仍登记在 active 表的任务不判死（心跳晚到不等于进程没了）。
 *  - 被判死的行一旦心跳恢复，startJob 的心跳会把状态改回 running（见下方 heartbeat），
 *    页面侧也会给 failed 留一小段观察期后再下结论。
 */
export function reapStaleJobs(db: Db = ensureMigrated()): number {
  const t = now();
  const aliveIds = [...active.keys()];
  const skipAlive = aliveIds.length ? ` AND id NOT IN (${aliveIds.map(() => "?").join(",")})` : "";
  const res = db
    .prepare(
      `UPDATE generation_task SET status = 'failed', error_json = ?, updated_at = ?
        WHERE status IN ('queued','running')
          AND COALESCE(heartbeat_at, updated_at) < ?${skipAlive}`,
    )
    .run(
      JSON.stringify({
        message:
          "任务心跳中断：可能是服务被挂起/进程卡住。若后台仍在写，心跳恢复后会自动改回运行中；确认没有在写再重新启动。",
        reaped: true,
      }),
      t,
      t - HEARTBEAT_STALE_MS,
      ...aliveIds,
    );
  return Number(res.changes ?? 0);
}

/**
 * 关服务时调用：立刻掐掉所有在跑的任务，并把这些行就地判失败。
 * 不这么做的话，Ctrl+C / 关窗口之后数据库里会留下「运行中」的行，
 * 阶段也会显示成运行中，直到下一次心跳超时清理才恢复。
 * 返回被标记的行数。
 */
export function shutdownJobs(message = "服务已停止，任务已中断", db: Db = ensureMigrated()): number {
  for (const [, j] of active) {
    try {
      j.controller.abort();
    } catch {
      /* 单个任务取消失败不影响其他任务 */
    }
  }
  const res = db
    .prepare(
      `UPDATE generation_task SET status = 'failed', error_json = ?, updated_at = ?
        WHERE status IN ('queued','running')`,
    )
    .run(JSON.stringify({ message }), now());
  return Number(res.changes ?? 0);
}

export interface StartJobOptions {
  projectId: string;
  stage: string;
  scopeKey?: string;
  run: (ctx: {
    setProgress: (p: JobProgress) => void;
    /** 仅在内存里保留的实时正文（用于 SSE 续接），不落库 */
    setLiveText: (text: string) => void;
    signal: AbortSignal;
  }) => Promise<unknown>;
}

/**
 * 启动后台任务：请求立即返回，任务在服务端继续跑。
 * 页面切走 / 换标签都不会中断，回来后通过 /tasks 重新接上进度。
 */
export function startJob(opts: StartJobOptions, db: Db = ensureMigrated()): { id: string } {
  const existing = findActiveJob(opts.projectId, opts.stage);
  if (existing) return { id: existing.id };

  const t = now();
  // 只把「心跳已经停了」的 running 行判失败；仍在心跳的任务说明在别的请求/进程里活着
  reapStaleJobs(db);

  // 跨路由/跨请求的同一阶段任务：数据库里还有心跳就直接复用，避免重复开写
  const running = db
    .prepare(
      `SELECT id FROM generation_task
        WHERE project_id = ? AND stage = ? AND status IN ('queued','running')
          AND COALESCE(heartbeat_at, updated_at) >= ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(opts.projectId, opts.stage, now() - HEARTBEAT_STALE_MS) as unknown as { id: string } | undefined;
  if (running) return { id: running.id };

  const id = ulid();
  const view: JobView = {
    id,
    projectId: opts.projectId,
    stage: opts.stage,
    scopeKey: opts.scopeKey ?? "",
    status: "running",
    progress: {},
    startedAt: t,
    updatedAt: t,
  };
  db.prepare(
    `INSERT INTO generation_task
      (id, project_id, stage, scope_key, status, progress_json, created_at, updated_at, heartbeat_at)
     VALUES (?, ?, ?, ?, 'running', '{}', ?, ?, ?)`,
  ).run(id, opts.projectId, opts.stage, view.scopeKey, t, t, t);

  const controller = new AbortController();
  const job: ActiveJob = { view, controller, lastPersist: 0, liveText: "" };
  active.set(id, job);

  // 启动前清掉可能残留的取消标记（同 id 复用的情况）
  clearCancelFlag(id, db);

  /** 任务已经算出最终结果后置真：防止收尾阶段的定时器把 done/failed 又写回 running */
  let finished = false;

  // 取消标记轮询：DELETE 可能落在别的路由模块实例里，只能通过数据库传达
  const cancelWatch = setInterval(() => {
    try {
      if (controller.signal.aborted) return;
      if (hasCancelFlag(id, db)) {
        clearCancelFlag(id, db);
        controller.abort();
      }
    } catch {
      /* ignore */
    }
  }, 1500);

  // 心跳：即使模型调用很久没有进度回调，也能证明任务还活着。
  // 顺带把状态扶回 running：宿主机休眠/事件循环短暂卡住时，轮询里的 reaper 可能
  // 先把行判成 failed；只要任务真的还活着，下一拍心跳就自愈，页面也能继续跟进。
  const heartbeat = setInterval(() => {
    try {
      if (finished || controller.signal.aborted) return;
      const hb = now();
      db.prepare(
        `UPDATE generation_task SET status = 'running', error_json = NULL, heartbeat_at = ?, updated_at = ?
          WHERE id = ? AND status IN ('queued','running','failed')`,
      ).run(hb, hb, id);
    } catch {
      /* ignore */
    }
  }, 10_000);

  const persistProgress = (force = false) => {
    const t = now();
    view.updatedAt = t;
    if (!force && t - job.lastPersist <= 1500) return;
    job.lastPersist = t;
    if (finished || controller.signal.aborted) return;
    try {
      db.prepare(
        `UPDATE generation_task SET progress_json = ?, status = 'running', error_json = NULL,
                heartbeat_at = ?, updated_at = ?
          WHERE id = ? AND status IN ('queued','running','failed')`,
      ).run(JSON.stringify(view.progress), t, t, id);
    } catch {
      /* 进度落库失败不影响任务 */
    }
  };

  const setProgress = (p: JobProgress) => {
    Object.assign(view.progress, p);
    persistProgress(p.done !== undefined || p.total !== undefined);
  };

  void (async () => {
    try {
      const result = await opts.run({
        setProgress,
        setLiveText: (text) => {
          job.liveText = text;
          view.progress.liveText = text.slice(-2000);
          persistProgress(false);
        },
        signal: controller.signal,
      });
      finished = true;
      const t1 = now();
      const status: JobStatus = controller.signal.aborted ? "cancelled" : "done";
      view.status = status;
      view.updatedAt = t1;
      delete view.progress.liveText;
      db.prepare(
        `UPDATE generation_task
            SET status = ?, result_json = ?, progress_json = ?, heartbeat_at = ?, updated_at = ?
          WHERE id = ?`,
      ).run(
        status,
        JSON.stringify(result ?? null),
        JSON.stringify(view.progress),
        t1,
        t1,
        id,
      );
    } catch (err) {
      finished = true;
      const t1 = now();
      const status: JobStatus = controller.signal.aborted ? "cancelled" : "failed";
      view.status = status;
      view.updatedAt = t1;
      delete view.progress.liveText;
      view.error = {
        message: controller.signal.aborted ? "已停止" : ((err as Error)?.message ?? "生成失败"),
      };
      db.prepare(
        `UPDATE generation_task SET status = ?, error_json = ?, progress_json = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?`,
      ).run(status, JSON.stringify(view.error), JSON.stringify(view.progress), t1, t1, id);
    } finally {
      clearInterval(heartbeat);
      clearInterval(cancelWatch);
      clearCancelFlag(id, db);
      active.delete(id);
    }
  })();

  return { id };
}

/**
 * 停止某个阶段的任务；正文生成支持中断，已写内容会保留。
 * 内存里找不到时（跨路由模块实例），把取消标记写进数据库，由任务自己中断。
 */
export function cancelJob(projectId: string, stage: string, db: Db = ensureMigrated()): boolean {
  let cancelled = false;
  for (const [, j] of active) {
    if (j.view.projectId === projectId && j.view.stage === stage) {
      j.controller.abort();
      cancelled = true;
    }
  }

  const row = db
    .prepare(
      `SELECT id FROM generation_task
        WHERE project_id = ? AND stage = ? AND status IN ('queued','running')
          AND COALESCE(heartbeat_at, updated_at) >= ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(projectId, stage, now() - HEARTBEAT_STALE_MS) as unknown as { id: string } | undefined;
  if (row) {
    setCancelFlag(row.id, db);
    cancelled = true;
  }
  return cancelled;
}

/** SSE 续接用：读取内存里的实时正文 */
export function getJobLive(id: string): string {
  return active.get(id)?.liveText ?? "";
}

export function getJobView(projectId: string, id: string, db: Db = ensureMigrated()): JobView | null {
  const hit = active.get(id);
  if (hit && hit.view.projectId === projectId) return hit.view;
  const row = db
    .prepare(
      `SELECT id, project_id, stage, scope_key, status, progress_json, error_json, result_json, created_at, updated_at
         FROM generation_task WHERE id = ? AND project_id = ?`,
    )
    .get(id, projectId) as unknown as Parameters<typeof rowToView>[0] | undefined;
  return row ? rowToView(row) : null;
}
