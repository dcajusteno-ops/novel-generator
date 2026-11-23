// 一键生成卷纲：按卷号顺序一卷一卷地生成，不并发、不越级。
// 页面上只是「点一下」，真正干活的是后台任务（stage = "volume.batch"），切页也不会中断。

import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { generateVolumeOutline } from "./generate.ts";

export interface VolumeBatchOptions {
  /** 从第几卷开始（默认第一卷没卷纲的那卷） */
  from?: number;
  /** 生成到第几卷（含） */
  to?: number;
  /** 本次最多生成几卷（默认全部缺的） */
  count?: number;
  /** 已经有卷纲的也重新生成 */
  force?: boolean;
}

export interface VolumeBatchContext {
  setProgress(p: { message: string; current?: number; done?: number; total?: number }): void;
  signal?: AbortSignal;
}

export interface VolumeBatchFailure {
  volumeIdx: number;
  message: string;
}

export interface VolumeBatchResult {
  generated: number;
  skipped: number;
  failed: VolumeBatchFailure[];
  from: number | null;
  to: number | null;
}

interface VolumeRow {
  idx: number;
}

/** 全书已经规划出来的卷号（升序） */
export function volumeIndexes(projectId: string, db: Db = ensureMigrated()): number[] {
  const rows = db
    .prepare(`SELECT idx FROM outline_volume WHERE project_id = ? ORDER BY idx ASC`)
    .all(projectId) as unknown as VolumeRow[];
  return rows.map((r) => Number(r.idx));
}

/** 已经有卷纲的卷号 */
export function volumesWithOutline(projectId: string, db: Db = ensureMigrated()): Set<number> {
  const rows = db
    .prepare(`SELECT volume_idx FROM volume_outline WHERE project_id = ?`)
    .all(projectId) as unknown as { volume_idx: number }[];
  return new Set(rows.map((r) => Number(r.volume_idx)));
}

/**
 * 算出这次要生成哪些卷：默认只补「还没有卷纲」的，按卷号从小到大，一卷一卷来。
 * 纯函数式的计划，不调模型——测试和页面提示都直接用它。
 */
export function planVolumeBatch(
  projectId: string,
  opts: VolumeBatchOptions = {},
  db: Db = ensureMigrated(),
): number[] {
  const all = volumeIndexes(projectId, db);
  const done = volumesWithOutline(projectId, db);
  const from = Number.isFinite(opts.from) ? Math.max(1, Math.floor(Number(opts.from))) : null;
  const to = Number.isFinite(opts.to) ? Math.floor(Number(opts.to)) : null;

  let list = all.filter((idx) => {
    if (from !== null && idx < from) return false;
    if (to !== null && idx > to) return false;
    if (!opts.force && done.has(idx)) return false;
    return true;
  });

  const count = Number.isFinite(opts.count) ? Math.floor(Number(opts.count)) : 0;
  if (count > 0) list = list.slice(0, count);
  return list;
}

export function volumeBatchPreview(projectId: string, db: Db = ensureMigrated()) {
  const all = volumeIndexes(projectId, db);
  const done = volumesWithOutline(projectId, db);
  const missing = all.filter((idx) => !done.has(idx));
  return {
    versions: all.length,
    done: done.size,
    missing,
    next: missing[0] ?? null,
  };
}

/** 按计划逐卷生成；单卷失败不打断整批，最后一起报。 */
export async function runVolumeBatch(
  projectId: string,
  opts: VolumeBatchOptions,
  ctx: VolumeBatchContext,
  db: Db = ensureMigrated(),
): Promise<VolumeBatchResult> {
  const plan = planVolumeBatch(projectId, opts, db);
  if (plan.length === 0) {
    return { generated: 0, skipped: 0, failed: [], from: null, to: null };
  }

  let generated = 0;
  let skipped = 0;
  const failed: VolumeBatchFailure[] = [];
  const from = plan[0]!;
  const to = plan[plan.length - 1]!;

  for (let i = 0; i < plan.length; i++) {
    if (ctx.signal?.aborted) {
      skipped += plan.length - i;
      break;
    }
    const idx = plan[i]!;
    ctx.setProgress({
      message: `第 ${i + 1}/${plan.length} 卷 · 正在生成第 ${idx} 卷卷纲…`,
      current: idx,
      done: i,
      total: plan.length,
    });
    try {
      const res = await generateVolumeOutline(projectId, idx, db, ctx.signal);
      // 生成结果里带了这一卷的问题清单；有 warn 也照常落库，页面上能看到
      const warn = res.issues.filter((x) => x.level === "warn").length;
      generated++;
      ctx.setProgress({
        message: `第 ${i + 1}/${plan.length} 卷 · 第 ${idx} 卷完成${warn ? `（${warn} 条待留意）` : "，0 偏差"}`,
        current: idx,
        done: i + 1,
        total: plan.length,
      });
    } catch (e) {
      const message = (e as Error).message || "生成失败";
      failed.push({ volumeIdx: idx, message });
      ctx.setProgress({
        message: `第 ${i + 1}/${plan.length} 卷 · 第 ${idx} 卷失败：${message}`,
        current: idx,
        done: i + 1,
        total: plan.length,
      });
    }
  }

  return { generated, skipped, failed, from, to };
}
