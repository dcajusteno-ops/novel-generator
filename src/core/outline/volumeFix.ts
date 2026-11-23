import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import {
  alignmentForProject,
  opMatchesKey,
  requiredForeshadowOps,
  validateVolumeAgainstBook,
  type ProjectAlignment,
  type VolumeAlignment,
} from "./align.ts";

/**
 * 卷纲偏差的「一键修复」：只做程序能确定改对的事，不调模型、不重写内容。
 *
 * 能确定性修的三类：
 *  1. 伏笔缺 plant / payoff —— 按伏笔计划把操作补进本卷 foreshadowOps；
 *  2. 数值跨卷接不上 —— 把本卷卷初改成上一卷卷末（卷末归生成管，不动）；
 *  3. 总纲点名本卷推进的支线没写 —— 补一条 subplotThreads。
 *
 * 修不了的两类（要重写内容，交给「重新生成本卷」）：
 *  · 转折点在卷纲节拍里找不到对应内容；
 *  · 卷与卷的叙事衔接（钩子没接住、换世界没交代、人物消失）。
 *
 * 同一个 `fixOneVolume` 支持 dryRun：检测时用它算「能修几处」，不会真的写库。
 */

export interface VolumeFixResult {
  fixed: number;
  opsAdded: number;
  numbersAligned: number;
  numbersSkipped: number;
  threadsAdded: number;
  /** 卷详情里的 resourcePlan 按契约回写了几卷（防「契约已对齐、详情还停在旧值」的假偏差） */
  detailSynced: number;
  remaining: number;
  details: { volumeIdx: number; changes: string[] }[];
  /** 没改但值得告诉用户的（比如数值差太多、故意不动） */
  notes: { volumeIdx: number; message: string }[];
  alignment: ProjectAlignment;
}

/** 这些偏差程序能确定性修掉 */
const AUTO_FIXABLE = new Set(["foreshadow", "metric-continuity", "subplot"]);

/**
 * 数值差得太多时不自动改：上一卷卷末可能是生成错的（比如积分写成负数），
 * 直接把本卷卷初改成那个值，会把错误往后传。差得大就留给「重新生成」。
 */
export function safeToAlign(prevEnd: number, curStart: number): boolean {
  if (Math.abs(prevEnd - curStart) < 1e-6) return true;
  const scale = Math.max(Math.abs(prevEnd), Math.abs(curStart), 1);
  const sameSign = (prevEnd < 0) === (curStart < 0);
  return sameSign && Math.abs(prevEnd - curStart) / scale <= 0.25;
}

/**
 * 当卷初和上一卷卷末差得超出「直接改起点」的容忍范围时，如果整卷可以**平移**过去
 * （差值与本卷自身的增量相比不算大），就把 start 和 end 一起平移，保留本卷的增长量。
 * 例：上一卷卷末 0，本卷 -100 → 650（增量 750），平移 -100 后变成 0 → 750。
 */
export function safeRebase(prevEnd: number, start: number, end: number): number | null {
  const delta = prevEnd - start;
  if (Math.abs(delta) < 1e-6) return 0;
  const span = Math.abs(end - start);
  const limit = Math.max(20, span * 0.4);
  return Math.abs(delta) <= limit ? delta : null;
}

interface VolumeDetailShape {
  subplotThreads?: { name: string; action?: string; note?: string }[];
  resourcePlan?: VolumeResourceShape;
  [k: string]: unknown;
}

interface VolumeResourceShape {
  numbers?: { metric: string; start: number; end: number }[];
  items?: unknown;
  rank?: unknown;
  countdown?: unknown;
  [k: string]: unknown;
}

const norm = (s: string) => s.replace(/[\s，。、；：！？“”"'（）【】《》…—\-·,.;:!?"'()\[\]{}]/gu, "");
function sameName(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}
function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface OneFix {
  changes: string[];
  notes: string[];
  ops: number;
  numbers: number;
  skipped: number;
  threads: number;
  wrote: boolean;
}

function fixOneVolume(projectId: string, volumeIdx: number, db: Db, dryRun = false, force = false): OneFix {
  const changes: string[] = [];
  const notes: string[] = [];
  let opsAdded = 0;
  let numbersAligned = 0;
  let numbersSkipped = 0;
  let threadsAdded = 0;
  const now = Date.now();

  const outline = db
    .prepare(`SELECT foreshadow_ops_json FROM volume_outline WHERE project_id = ? AND volume_idx = ?`)
    .get(projectId, volumeIdx) as { foreshadow_ops_json: string } | undefined;
  if (!outline) return { changes, notes, ops: 0, numbers: 0, skipped: 0, threads: 0, wrote: false };

  // 1. 伏笔操作补齐
  const ops = parseJson<{ key: string; action: string }[]>(outline.foreshadow_ops_json, []);
  for (const need of requiredForeshadowOps(projectId, volumeIdx, db)) {
    if (ops.some((o) => o.action === need.action && opMatchesKey(o.key, need.key))) continue;
    ops.push({ key: need.key, action: need.action });
    opsAdded++;
    changes.push(`补伏笔操作：${need.action}「${need.key}」（第 ${need.chapter} 章）`);
  }
  if (opsAdded > 0 && !dryRun) {
    db.prepare(`UPDATE volume_outline SET foreshadow_ops_json = ?, updated_at = ? WHERE project_id = ? AND volume_idx = ?`).run(
      JSON.stringify(ops.slice(0, 40)),
      now,
      projectId,
      volumeIdx,
    );
  }

  // 2. 数值接续 + 3. 支线补登记
  const detailRow = db
    .prepare(`SELECT detail_json FROM volume_outline_detail WHERE project_id = ? AND volume_idx = ?`)
    .get(projectId, volumeIdx) as { detail_json: string } | undefined;
  const detail = parseJson<VolumeDetailShape>(detailRow?.detail_json, {});
  let detailDirty = false;

  if (volumeIdx > 1) {
    const prevRow = db
      .prepare(`SELECT contract_json FROM outline_contract WHERE project_id = ? AND scope = 'volume' AND ref_idx = ?`)
      .get(projectId, volumeIdx - 1) as { contract_json: string } | undefined;
    const prev = parseJson<{ numbers?: { metric: string; start: number; end: number }[] }>(prevRow?.contract_json, {});
    const cur = detail.resourcePlan?.numbers ?? [];
    if (prev.numbers?.length && cur.length) {
      const next = cur.map((n) => {
        const p = prev.numbers!.find((x) => sameName(x.metric, n.metric));
        if (!p || Math.abs(p.end - n.start) < 0.001) return n;
        if (force || safeToAlign(p.end, n.start)) {
          numbersAligned++;
          changes.push(`${n.metric}：卷初 ${n.start} → ${p.end}（接上一卷卷末）`);
          return { ...n, start: p.end };
        }
        // 直接改起点太冒险，试试整卷平移
        const delta = safeRebase(p.end, n.start, n.end);
        if (delta === null) {
          numbersSkipped++;
          notes.push(
            `${n.metric}：本卷卷初 ${n.start}，上一卷卷末 ${p.end}，差太多且没法平移（本卷增量只有 ${n.end - n.start}），建议重新生成其中一卷`,
          );
          return n;
        }
        numbersAligned++;
        changes.push(
          `${n.metric}：整卷平移 ${delta > 0 ? "+" : ""}${delta}，卷初 ${n.start} → ${n.start + delta}、卷末 ${n.end} → ${n.end + delta}（保持本卷增量 ${n.end - n.start}）`,
        );
        return { ...n, start: n.start + delta, end: n.end + delta };
      });
      if (numbersAligned > 0) {
        detail.resourcePlan = { ...(detail.resourcePlan ?? {}), numbers: next };
        detailDirty = true;
      }
    }
    // 契约里也存了一份起点，顺手对齐
    const curContract = db
      .prepare(`SELECT contract_json FROM outline_contract WHERE project_id = ? AND scope = 'volume' AND ref_idx = ?`)
      .get(projectId, volumeIdx) as { contract_json: string } | undefined;
    if (curContract && prev.numbers?.length) {
      const cc = parseJson<{ numbers?: { metric: string; start: number; end: number }[] }>(curContract.contract_json, {});
      let dirty = false;
      const nums = (cc.numbers ?? []).map((n) => {
        const p = prev.numbers!.find((x) => sameName(x.metric, n.metric));
        if (!p || Math.abs(p.end - n.start) < 0.001) return n;
        if (force || safeToAlign(p.end, n.start)) {
          dirty = true;
          return { ...n, start: p.end };
        }
        const delta = safeRebase(p.end, n.start, n.end);
        if (delta === null) return n;
        dirty = true;
        return { ...n, start: n.start + delta, end: n.end + delta };
      });
      if (dirty && !dryRun) {
        cc.numbers = nums;
        db.prepare(`UPDATE outline_contract SET contract_json = ? WHERE project_id = ? AND scope = 'volume' AND ref_idx = ?`).run(
          JSON.stringify(cc),
          projectId,
          volumeIdx,
        );
      }
    }
  }

  const bookRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as { detail_json: string } | undefined;
  const bookDetail = parseJson<{ subplots?: { name: string; volumes?: number[] }[] }>(bookRow?.detail_json, {});
  const threads = detail.subplotThreads ?? [];
  for (const s of bookDetail.subplots ?? []) {
    if (!Array.isArray(s.volumes) || !s.volumes.includes(volumeIdx)) continue;
    if (threads.some((t) => sameName(t.name, s.name))) continue;
    threads.push({ name: s.name, action: "推进（自动补齐，请补一句具体进展）" });
    threadsAdded++;
    detailDirty = true;
    changes.push(`补支线：「${s.name}」（总纲点名本卷推进）`);
  }
  if (threadsAdded > 0) detail.subplotThreads = threads;

  if (detailDirty && !dryRun) {
    if (detailRow) {
      db.prepare(`UPDATE volume_outline_detail SET detail_json = ?, updated_at = ? WHERE project_id = ? AND volume_idx = ?`).run(
        JSON.stringify(detail),
        now,
        projectId,
        volumeIdx,
      );
    } else {
      db.prepare(`INSERT INTO volume_outline_detail (project_id, volume_idx, detail_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
        projectId,
        volumeIdx,
        JSON.stringify(detail),
        now,
        now,
      );
    }
  }

  return {
    changes,
    notes,
    ops: opsAdded,
    numbers: numbersAligned,
    skipped: numbersSkipped,
    threads: threadsAdded,
    wrote: opsAdded + numbersAligned + threadsAdded > 0,
  };
}

function volumeRowsToFix(projectId: string, db: Db, volumeIdx?: number): { idx: number }[] {
  const rows = volumeIdx
    ? [{ idx: volumeIdx }]
    : (db.prepare(`SELECT idx FROM outline_volume WHERE project_id = ? ORDER BY idx`).all(projectId) as { idx: number }[]);
  return rows.filter((r) => !!db.prepare(`SELECT 1 AS ok FROM volume_outline WHERE project_id = ? AND volume_idx = ?`).get(projectId, r.idx));
}

/**
 * 卷纲详情里的 `resourcePlan` 和卷契约里的 `numbers / items / rank / countdown` 是同一条数值链的两份拷贝：
 * 契约是校验和章纲推链的唯一依据，详情只负责展示。以前「一键重算数值链」只写了契约，
 * 详情还停在旧值，于是「与总纲对齐」读详情就报出并不存在的断层（同一卷契约 ok、对齐却报错）。
 * 这里以契约为准回写详情，让两边永远说的是同一件事。
 */
export function syncDetailFromContract(projectId: string, db: Db = ensureMigrated()): { synced: number } {
  const now = Date.now();
  const rows = db
    .prepare(
      `SELECT ref_idx AS idx, contract_json AS contract FROM outline_contract WHERE project_id = ? AND scope = 'volume' ORDER BY ref_idx`,
    )
    .all(projectId) as { idx: number; contract: string }[];
  let synced = 0;
  for (const row of rows) {
    const contract = parseJson<VolumeResourceShape>(row.contract, {});
    const detailRow = db
      .prepare(`SELECT detail_json FROM volume_outline_detail WHERE project_id = ? AND volume_idx = ?`)
      .get(projectId, row.idx) as { detail_json: string } | undefined;
    if (!detailRow) continue;
    const detail = parseJson<VolumeDetailShape>(detailRow.detail_json, {});
    const current = detail.resourcePlan ?? {};
    const next: VolumeResourceShape = { ...current };
    if (contract.numbers?.length) {
      next.numbers = contract.numbers.map((n) => ({ metric: n.metric, start: n.start, end: n.end }));
    }
    if (contract.items) next.items = contract.items;
    if (contract.rank) next.rank = contract.rank;
    if (contract.countdown) next.countdown = contract.countdown;
    if (JSON.stringify(next) === JSON.stringify(current)) continue;
    detail.resourcePlan = next;
    db.prepare(`UPDATE volume_outline_detail SET detail_json = ?, updated_at = ? WHERE project_id = ? AND volume_idx = ?`).run(
      JSON.stringify(detail),
      now,
      projectId,
      row.idx,
    );
    synced++;
  }
  return { synced };
}

/** 对全部卷（或指定卷）跑一遍确定性修复，返回修了什么 + 修完还剩多少偏差。 */
export function applyVolumeFix(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: { volumeIdx?: number; forceNumbers?: boolean } = {},
): VolumeFixResult {
  let opsAdded = 0;
  let numbersAligned = 0;
  let numbersSkipped = 0;
  let threadsAdded = 0;
  const details: { volumeIdx: number; changes: string[] }[] = [];
  const notes: { volumeIdx: number; message: string }[] = [];

  // 先把「契约已对齐、详情还是旧值」的卷同步掉，否则修复与对齐检查会各看一份数据
  const { synced: detailSynced } = syncDetailFromContract(projectId, db);

  for (const r of volumeRowsToFix(projectId, db, opts.volumeIdx)) {
    const res = fixOneVolume(projectId, r.idx, db, false, !!opts.forceNumbers);
    opsAdded += res.ops;
    numbersAligned += res.numbers;
    numbersSkipped += res.skipped;
    threadsAdded += res.threads;
    // 只把「真的改了东西」的卷算进 fixed；纯提醒（差太多没改）不占名额
    if (res.wrote) details.push({ volumeIdx: r.idx, changes: res.changes });
    for (const n of res.notes) notes.push({ volumeIdx: r.idx, message: n });
  }

  const alignment = alignmentForProject(projectId, db);
  return {
    fixed: details.length,
    opsAdded,
    numbersAligned,
    numbersSkipped,
    threadsAdded,
    detailSynced,
    remaining: alignment.summary.warn,
    details,
    notes,
    alignment,
  };
}

/** 单卷版本，卷纲页的按钮用。 */
export function applyVolumeFixForOne(
  projectId: string,
  volumeIdx: number,
  db: Db = ensureMigrated(),
  opts: { forceNumbers?: boolean } = {},
): { fixes: string[]; notes: string[]; alignment: VolumeAlignment } {
  const res = applyVolumeFix(projectId, db, { volumeIdx, forceNumbers: opts.forceNumbers });
  return {
    fixes: res.details[0]?.changes ?? [],
    notes: res.notes.filter((n) => n.volumeIdx === volumeIdx).map((n) => n.message),
    alignment: validateVolumeAgainstBook(projectId, volumeIdx, db),
  };
}

// ---------------------------------------------------------------- 一键检测

export interface VolumeDeviation {
  volumeIdx: number;
  ok: boolean;
  checked: number;
  issues: { level: string; code: string; message: string }[];
  /** 程序现在就能改掉的处数 */
  fixable: number;
  /** 改动会被守卫拦下（差太多）的处数 */
  skipped: number;
  /** 必须重新生成才能消掉的处数 */
  regenerate: number;
}

export interface DeviationReport {
  volumes: VolumeDeviation[];
  summary: {
    volumes: number;
    dirty: number;
    fixableIssues: number;
    fixableVolumes: number;
    skippedIssues: number;
    regenerateIssues: number;
    regenerateVolumes: number;
    issueCount: number;
  };
}

/**
 * 一键检测：只读，不改库（内部用 dryRun 试算，不落盘）。
 * 把每卷偏差按「现在就能修 / 差太大不敢修 / 只能重新生成」分开。
 */
export function detectVolumeDeviations(projectId: string, db: Db = ensureMigrated()): DeviationReport {
  const rows = db
    .prepare(`SELECT idx FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as { idx: number }[];

  const volumes: VolumeDeviation[] = [];
  let fixableIssues = 0;
  let regenerateIssues = 0;
  let skippedIssues = 0;
  let fixableVolumes = 0;
  let regenerateVolumes = 0;
  let dirty = 0;
  let issueCount = 0;

  for (const r of rows) {
    const a = validateVolumeAgainstBook(projectId, r.idx, db);
    // 「还没有卷纲」是待办不是偏差
    const real = a.issues.filter((i) => i.code !== "no-outline");
    const dry = fixOneVolume(projectId, r.idx, db, true);
    const fixable = dry.ops + dry.numbers + dry.threads;
    const skipped = dry.skipped;
    const regenerate = Math.max(0, real.length - fixable - skipped);

    issueCount += real.length;
    if (real.length > 0) dirty++;
    if (fixable > 0) {
      fixableVolumes++;
      fixableIssues += fixable;
    }
    if (regenerate > 0) {
      regenerateVolumes++;
      regenerateIssues += regenerate;
    }
    skippedIssues += skipped;
    volumes.push({
      volumeIdx: r.idx,
      ok: a.ok && real.length === 0,
      checked: a.checked,
      issues: real,
      fixable,
      skipped,
      regenerate,
    });
  }

  return {
    volumes,
    summary: {
      volumes: rows.length,
      dirty,
      fixableIssues,
      fixableVolumes,
      skippedIssues,
      regenerateIssues,
      regenerateVolumes,
      issueCount,
    },
  };
}
