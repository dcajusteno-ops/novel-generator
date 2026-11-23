import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import {
  getContract,
  saveContract,
  validateVolumeContract,
  type BookContract,
  type VolumeContract,
} from "./contract.ts";

/**
 * 重算数值链：让「卷初 + 收入 − 支出 = 卷末」和「本卷卷末 = 下一卷卷初」同时成立。
 *
 * 为什么需要它：卷纲是模型一卷一卷生成的，收支条目（income/spends）和起止数经常对不上；
 * 前面「一键修复」只挪了卷初/卷末，收支没动，于是校验里会冒出「卷内收支不平」。
 * 这里按顺序一节一节往后推：卷初取上一卷卷末（第一卷取全书初始值），卷末由本卷收支算出来。
 *
 * 会顺手夹掉两类明显笔误：倒计时卷末大于卷初、阶位往下退（阶梯里往回走）。
 * 章号越界的收支/物品变化夹到本卷范围内。
 */
export interface RebalanceResult {
  volumes: number;
  changedVolumes: number;
  metricsAdjusted: number;
  chaptersClamped: number;
  countdownClamped: number;
  rankClamped: number;
  notes: { volumeIdx: number; message: string }[];
}

const sameMetric = (a: string, b: string) => a.trim() === b.trim();

function clampChapter(ch: number, from: number, to: number): number {
  return Math.min(to, Math.max(from, Math.round(ch)));
}

export function rebalanceVolumeNumbers(projectId: string, db: Db = ensureMigrated()): RebalanceResult {
  const book = getContract<BookContract>(projectId, "book", 0, db)?.value ?? null;
  const vols = db
    .prepare("SELECT idx, from_chapter, to_chapter FROM outline_volume WHERE project_id = ? ORDER BY idx")
    .all(projectId) as { idx: number; from_chapter: number; to_chapter: number }[];

  const prevEnd = new Map<string, number>();
  let changedVolumes = 0;
  let metricsAdjusted = 0;
  let chaptersClamped = 0;
  let countdownClamped = 0;
  let rankClamped = 0;
  const notes: { volumeIdx: number; message: string }[] = [];

  for (const v of vols) {
    const row = getContract<VolumeContract>(projectId, "volume", v.idx, db);
    if (!row) continue;
    const vc = row.value;

    // 这一卷的章纲已经基本写完时，章纲里的数值链才是事实，重算卷纲只会把两边拆散
    // （曾出现：卷纲重算后，12 章写好的章纲全部「超出本卷区间」）。
    const span = Math.max(1, v.to_chapter - v.from_chapter + 1);
    const outlined = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM outline_contract
           WHERE project_id = ? AND scope = 'chapter' AND ref_idx BETWEEN ? AND ?`,
        )
        .get(projectId, v.from_chapter, v.to_chapter) as { n: number }
    ).n;
    if (outlined >= span * 0.6) {
      if (prevEnd.size) {
        notes.push({ volumeIdx: v.idx, message: "本卷章纲已写，按章纲数值链为准，未重算" });
        // 卷末状态仍要往后传，保持跨卷接续
        for (const n of vc.numbers ?? []) if (!prevEnd.has(n.metric)) prevEnd.set(n.metric, n.end);
      }
      continue;
    }

    let changed = false;

    for (const n of vc.numbers ?? []) {
      const income = (n.income ?? []).reduce((s, x) => s + x.amount, 0);
      const spend = (n.spends ?? []).reduce((s, x) => s + x.amount, 0);

      // 起点：第一卷对齐全书初始值，其余对齐上一卷卷末
      let start = n.start;
      if (v.idx === 1) {
        const bm = book?.metrics?.find((m) => sameMetric(m.name, n.metric));
        if (bm && Math.abs(bm.start - n.start) > 1e-6) start = bm.start;
      } else if (prevEnd.has(n.metric)) {
        start = prevEnd.get(n.metric)!;
      }
      const end = start + income - spend;
      if (Math.abs(start - n.start) > 1e-6 || Math.abs(end - n.end) > 1e-6) {
        metricsAdjusted++;
        changed = true;
        notes.push({ volumeIdx: v.idx, message: `${n.metric}：${n.start} → ${n.end} 重算为 ${start} → ${end}` });
        n.start = start;
        n.end = end;
      }
      prevEnd.set(n.metric, end);

      // 收支章号越界
      for (const x of [...(n.income ?? []), ...(n.spends ?? [])]) {
        const c = clampChapter(x.chapter, v.from_chapter, v.to_chapter);
        if (c !== x.chapter) {
          x.chapter = c;
          chaptersClamped++;
          changed = true;
        }
      }
    }

    if (vc.countdown && vc.countdown.start != null && vc.countdown.end != null && vc.countdown.end > vc.countdown.start) {
      notes.push({ volumeIdx: v.idx, message: `倒计时卷末 ${vc.countdown.end} 大于卷初 ${vc.countdown.start}，已夹回卷初` });
      vc.countdown.end = vc.countdown.start;
      countdownClamped++;
      changed = true;
    }

    if (book && vc.rank) {
      const si = book.powerLadder.indexOf(vc.rank.start);
      const ei = book.powerLadder.indexOf(vc.rank.end);
      if (si >= 0 && ei >= 0 && ei < si) {
        notes.push({ volumeIdx: v.idx, message: `阶位从 ${vc.rank.start} 退到 ${vc.rank.end}，已改为不倒退` });
        vc.rank.end = vc.rank.start;
        rankClamped++;
        changed = true;
      }
    }

    for (const it of vc.items ?? []) {
      const c = clampChapter(it.chapter, v.from_chapter, v.to_chapter);
      if (c !== it.chapter) {
        it.chapter = c;
        chaptersClamped++;
        changed = true;
      }
    }

    if (changed) {
      changedVolumes++;
      const errors = validateVolumeContract(vc, { idx: v.idx, fromChapter: v.from_chapter, toChapter: v.to_chapter }, book);
      saveContract(projectId, "volume", v.idx, vc, errors, db);
      // 详情页读的是 volume_outline_detail，同步一份
      const detailRow = db
        .prepare("SELECT detail_json FROM volume_outline_detail WHERE project_id = ? AND volume_idx = ?")
        .get(projectId, v.idx) as { detail_json: string } | undefined;
      if (detailRow) {
        try {
          const detail = JSON.parse(detailRow.detail_json) as { resourcePlan?: unknown; [k: string]: unknown };
          detail.resourcePlan = vc;
          db.prepare("UPDATE volume_outline_detail SET detail_json = ?, updated_at = ? WHERE project_id = ? AND volume_idx = ?").run(
            JSON.stringify(detail),
            Date.now(),
            projectId,
            v.idx,
          );
        } catch {
          /* detail_json 坏了就不动它 */
        }
      }
    }
  }

  return {
    volumes: vols.length,
    changedVolumes,
    metricsAdjusted,
    chaptersClamped,
    countdownClamped,
    rankClamped,
    notes,
  };
}

/**
 * 连章纲一起重算：卷纲数值链自洽 + 每一章的 numbersAfter 按同一张收支计划推出来。
 *
 * 为什么还要这一步：`rebalanceVolumeNumbers` 只动卷纲，章纲里的数值还是模型当次瞎写的，
 * 于是会出现「卷纲 1300、第 210 章却是 125」这类断裂，校验里又冒出「从 125 变到 1250 没写明收支」。
 * 这里以「卷纲收支计划」为唯一真相，把两边一起推平，并把数值夹进全书上下限。
 */
export interface RebuildResult {
  volumes: number;
  changedVolumes: number;
  chapterRows: number;
  metricsAdjusted: number;
  clamped: number;
  notes: { volumeIdx: number; message: string }[];
}

export function rebuildNumberChain(projectId: string, db: Db = ensureMigrated()): RebuildResult {
  const book = getContract<BookContract>(projectId, "book", 0, db)?.value ?? null;
  const bounds = (metric: string): { min?: number; max?: number; start?: number } =>
    book?.metrics?.find((m) => sameMetric(m.name, metric)) ?? {};
  const clampValue = (metric: string, value: number): number => {
    const b = bounds(metric);
    let v = value;
    if (b.min != null && v < b.min) v = b.min;
    if (b.max != null && v > b.max) v = b.max;
    return v;
  };

  const vols = db
    .prepare("SELECT idx, from_chapter, to_chapter FROM outline_volume WHERE project_id = ? ORDER BY idx")
    .all(projectId) as { idx: number; from_chapter: number; to_chapter: number }[];

  const prevEnd = new Map<string, number>();
  const notes: { volumeIdx: number; message: string }[] = [];
  let changedVolumes = 0;
  let metricsAdjusted = 0;
  let chapterRows = 0;
  let clamped = 0;

  for (const v of vols) {
    const row = getContract<VolumeContract>(projectId, "volume", v.idx, db);
    if (!row) continue;
    const vc = row.value;
    let changed = false;

    for (const n of vc.numbers ?? []) {
      const b = bounds(n.metric);
      let start = prevEnd.has(n.metric) ? prevEnd.get(n.metric)! : (b.start ?? n.start);
      const clampedStart = clampValue(n.metric, start);
      if (clampedStart !== start) {
        start = clampedStart;
        clamped++;
      }
      // 先归一化：收入/支出都取绝对值，丢掉非数字。模型写的负收入如果留着，
      // 后面的 filter(amount > 0) 会把它删掉，导致「卷初 + 收支 ≠ 卷末」。
      n.income = (n.income ?? [])
        .filter((x) => Number.isFinite(x.amount))
        .map((x) => ({ ...x, amount: Math.abs(x.amount) }));
      n.spends = (n.spends ?? [])
        .filter((x) => Number.isFinite(x.amount))
        .map((x) => ({ ...x, amount: Math.abs(x.amount) }));
      const sumIn = () => (n.income ?? []).reduce((s, x) => s + x.amount, 0);
      const sumSp = () => (n.spends ?? []).reduce((s, x) => s + x.amount, 0);
      const beforeIn = sumIn();
      const beforeSp = sumSp();
      let end = start + sumIn() - sumSp();

      // 夹上下限时不能只改 ended：那样「卷初 + 收入 − 支出 = 卷末」又对不上了。
      // 超上限就把收入条目从后往前削掉同等额度，低于下限就削支出。
      const trim = (list: { amount: number }[], need: number) => {
        let left = need;
        for (let k = list.length - 1; k >= 0 && left > 0; k--) {
          const take = Math.min(list[k]!.amount, left);
          list[k] = { ...list[k]!, amount: list[k]!.amount - take };
          left -= take;
        }
        return left;
      };
      if (b.max != null && end > b.max) {
        const left = trim(n.income ?? [], end - b.max);
        if (left > 0) trim(n.spends ?? [], -left);
        end = start + sumIn() - sumSp();
        clamped++;
      }
      if (b.min != null && end < b.min) {
        const left = trim(n.spends ?? [], b.min - end);
        if (left > 0) trim(n.income ?? [], -left);
        end = start + sumIn() - sumSp();
        clamped++;
      }
      n.income = (n.income ?? []).filter((x) => x.amount > 0);
      n.spends = (n.spends ?? []).filter((x) => x.amount > 0);
      // 收支条目被削掉也算改动，否则「只削了收入、起止没变」的卷不会被保存
      if (Math.abs(beforeIn - sumIn()) > 1e-6 || Math.abs(beforeSp - sumSp()) > 1e-6) {
        changed = true;
        metricsAdjusted++;
        notes.push({
          volumeIdx: v.idx,
          message: `${n.metric}：收支条目按上下限削掉 ${(beforeIn - sumIn()).toFixed(1)} 收入 / ${(beforeSp - sumSp()).toFixed(1)} 支出，保持卷内收支平`,
        });
      }
      if (Math.abs(start - n.start) > 1e-6 || Math.abs(end - n.end) > 1e-6) {
        metricsAdjusted++;
        changed = true;
        notes.push({
          volumeIdx: v.idx,
          message: `${n.metric}：${n.start} → ${n.end} 重算为 ${start} → ${end}`,
        });
        n.start = start;
        n.end = end;
      }
      prevEnd.set(n.metric, end);
    }

    if (changed) {
      changedVolumes++;
      const errors = validateVolumeContract(
        vc,
        { idx: v.idx, fromChapter: v.from_chapter, toChapter: v.to_chapter },
        book,
      );
      saveContract(projectId, "volume", v.idx, vc, errors, db);
      const detailRow = db
        .prepare("SELECT detail_json FROM volume_outline_detail WHERE project_id = ? AND volume_idx = ?")
        .get(projectId, v.idx) as { detail_json: string } | undefined;
      if (detailRow) {
        try {
          const detail = JSON.parse(detailRow.detail_json) as Record<string, unknown>;
          detail.resourcePlan = vc;
          db.prepare(
            "UPDATE volume_outline_detail SET detail_json = ?, updated_at = ? WHERE project_id = ? AND volume_idx = ?",
          ).run(JSON.stringify(detail), Date.now(), projectId, v.idx);
        } catch {
          /* detail_json 坏了就不动它 */
        }
      }
    }

    // 章纲：按同一张收支计划逐章推值
    const rows = db
      .prepare(
        `SELECT ref_idx, contract_json FROM outline_contract
         WHERE project_id = ? AND scope = 'chapter' AND ref_idx BETWEEN ? AND ? ORDER BY ref_idx`,
      )
      .all(projectId, v.from_chapter, v.to_chapter) as { ref_idx: number; contract_json: string }[];
    if (!rows.length) continue;

    const moves = new Map<number, { metric: string; amount: number }[]>();
    for (const n of vc.numbers ?? []) {
      for (const x of n.income ?? []) {
        const list = moves.get(x.chapter) ?? [];
        list.push({ metric: n.metric, amount: Math.abs(x.amount) });
        moves.set(x.chapter, list);
      }
      for (const x of n.spends ?? []) {
        const list = moves.get(x.chapter) ?? [];
        list.push({ metric: n.metric, amount: -Math.abs(x.amount) });
        moves.set(x.chapter, list);
      }
    }
    const chain = new Map<string, number>();
    for (const n of vc.numbers ?? []) chain.set(n.metric, n.start);

    for (const r of rows) {
      const cur = JSON.parse(r.contract_json) as {
        numbersAfter?: { metric: string; value: number }[];
        [k: string]: unknown;
      };
      for (const m of moves.get(r.ref_idx) ?? []) {
        chain.set(m.metric, (chain.get(m.metric) ?? 0) + m.amount);
      }
      const numbers = [...(cur.numbersAfter ?? [])];
      for (const n of vc.numbers ?? []) {
        const raw = chain.get(n.metric);
        if (raw == null) continue;
        const value = clampValue(n.metric, raw);
        chain.set(n.metric, value);
        const at = numbers.findIndex((x) => sameMetric(x.metric, n.metric));
        if (at >= 0) {
          if (numbers[at]!.value !== value) numbers[at] = { ...numbers[at]!, value };
        } else if (rows.length > 1) {
          numbers.push({ metric: n.metric, value });
        }
      }
      cur.numbersAfter = numbers;
      db.prepare("UPDATE outline_contract SET contract_json = ?, updated_at = ? WHERE project_id = ? AND scope = 'chapter' AND ref_idx = ?").run(
        JSON.stringify(cur),
        Date.now(),
        projectId,
        r.ref_idx,
      );
      chapterRows++;
    }
  }

  return { volumes: vols.length, changedVolumes, chapterRows, metricsAdjusted, clamped, notes };
}
