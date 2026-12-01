import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { checkStateDrift } from "../outline/contract.ts";
import { verifyContinuity } from "../continuity/verify.ts";
import { extractChapterState, renderStateBlock } from "../state/state.ts";
import { pruneItemsAtChapter } from "../state/itemHistory.ts";
import { fixIssueBySentence } from "../audit/sentenceFix.ts";
import { applyArithmeticRepair } from "../continuity/settleArithmetic.ts";
import { applyPatches, type PatchProposal } from "../audit/patch.ts";
import { restoreChapters } from "../audit/patch.ts";
import type { AuditIssue } from "../audit/audit.ts";

/**
 * 章末结算：写完一章、抽完状态卡之后，把「章纲契约值」与「单章规则」对一遍。
 * 对不上就做一次定点补写，补完再抽一次状态卡确认；对不平则回滚并如实标记。
 * 只处理可判定事实（数值/倒计时/物品/阶位/地点），不碰叙事判断。
 */

export interface SettleDrift {
  kind: "contract" | "rule";
  message: string;
  evidence?: { chapter: number; quote: string }[];
}

export interface SettleResult {
  chapterIdx: number;
  before: string[];
  after: string[];
  status: "clean" | "settled" | "unresolved" | "skipped";
  changed: boolean;
  note?: string;
}

export interface SettleContext {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  /**
   * 调用方刚刚抽过状态卡（比如自动巡航里刚跑完 digest/extract）。
   * 这时跳过结算开头的重复抽取，能省一次模型调用；补丁后仍会强制复抽。
   */
  stateFresh?: boolean;
}

export interface StoredSettle {
  status: SettleResult["status"];
  drift: string[];
  note: string;
  updatedAt: number;
}

/** 落库：章节页刷新时直接读这里，不用重新对账 */
export function saveSettleResult(projectId: string, chapterIdx: number, r: SettleResult, db: Db): void {
  try {
    const drift = r.after.length ? r.after : r.before;
    db.prepare(
      `INSERT INTO chapter_settle (id, project_id, chapter_idx, status, drift_json, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         drift_json = excluded.drift_json,
         note = excluded.note,
         updated_at = excluded.updated_at`,
    ).run(
      `${projectId}:${chapterIdx}`,
      projectId,
      chapterIdx,
      r.status,
      JSON.stringify(drift.slice(0, 12)),
      (r.note ?? "").slice(0, 500),
      Date.now(),
    );
    // 历史：保留每章最近 20 次，便于回看结算轨迹
    db.prepare(
      `INSERT INTO chapter_settle_run (id, project_id, chapter_idx, status, drift_json, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `${projectId}:${chapterIdx}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      projectId,
      chapterIdx,
      r.status,
      JSON.stringify(drift.slice(0, 12)),
      (r.note ?? "").slice(0, 500),
      Date.now(),
    );
    db.prepare(
      `DELETE FROM chapter_settle_run
        WHERE project_id = ? AND chapter_idx = ?
          AND id NOT IN (
            SELECT id FROM chapter_settle_run
             WHERE project_id = ? AND chapter_idx = ?
             ORDER BY created_at DESC, rowid DESC LIMIT 20
          )`,
    ).run(projectId, chapterIdx, projectId, chapterIdx);
  } catch {
    // 落库失败不影响正文与结算结果
  }
}

export interface SettleRun {
  status: SettleResult["status"];
  drift: string[];
  note: string;
  createdAt: number;
}

export function getSettleHistory(projectId: string, chapterIdx: number, db: Db, limit = 10): SettleRun[] {
  const rows = db
    .prepare(
      `SELECT status, drift_json, note, created_at FROM chapter_settle_run
        WHERE project_id = ? AND chapter_idx = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, chapterIdx, limit) as unknown as {
    status: string;
    drift_json: string;
    note: string;
    created_at: number;
  }[];
  return rows.map((row) => {
    let drift: string[] = [];
    try {
      const parsed = JSON.parse(row.drift_json);
      if (Array.isArray(parsed)) drift = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      // 忽略坏 JSON
    }
    return { status: row.status as SettleRun["status"], drift, note: row.note, createdAt: row.created_at };
  });
}

export function getSettleResult(projectId: string, chapterIdx: number, db: Db): StoredSettle | null {
  const row = db
    .prepare(`SELECT status, drift_json, note, updated_at FROM chapter_settle WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as
    | { status: string; drift_json: string; note: string; updated_at: number }
    | undefined;
  if (!row) return null;
  let drift: string[] = [];
  try {
    const parsed = JSON.parse(row.drift_json);
    if (Array.isArray(parsed)) drift = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    // 忽略坏 JSON
  }
  return {
    status: row.status as StoredSettle["status"],
    drift,
    note: row.note,
    updatedAt: row.updated_at,
  };
}

/** 只读对账：给 UI/测试用，不调模型 */
export function collectSettleDrift(projectId: string, chapterIdx: number, db: Db): SettleDrift[] {
  const out: SettleDrift[] = [];
  for (const message of checkStateDrift(projectId, chapterIdx, db)) {
    // 「正文未出现该数值」多半是状态卡没抽到（计数类/中文表述），不是正文矛盾；
    // 让模型补写这类指标风险大于收益，只报告可对比的差值。
    if (/正文未出现该数值/.test(message)) continue;
    out.push({ kind: "contract", message });
  }
  for (const issue of verifyContinuity(projectId, db, { from: chapterIdx, to: chapterIdx })) {
    if (issue.severity !== "error") continue;
    if (!issue.chapters.includes(chapterIdx)) continue;
    out.push({
      kind: "rule",
      message: `${issue.type}：${issue.description}`,
      evidence: (issue.evidence ?? []).slice(0, 3),
    });
  }
  return out;
}

function qualityVerdict(db: Db, projectId: string, chapterIdx: number): string | null {
  const row = db
    .prepare("SELECT quality_json FROM chapter WHERE project_id = ? AND chapter_idx = ?")
    .get(projectId, chapterIdx) as { quality_json?: string | null } | undefined;
  if (!row?.quality_json) return null;
  try {
    return (JSON.parse(row.quality_json) as { verdict?: string }).verdict ?? null;
  } catch {
    return null;
  }
}

function markSettled(db: Db, projectId: string, chapterIdx: number): void {
  const row = db
    .prepare("SELECT status FROM chapter WHERE project_id = ? AND chapter_idx = ?")
    .get(projectId, chapterIdx) as { status?: string } | undefined;
  if (row?.status !== "needs_review") return;
  if (qualityVerdict(db, projectId, chapterIdx) === "fail") return;
  db.prepare("UPDATE chapter SET status = 'generated', updated_at = ? WHERE project_id = ? AND chapter_idx = ?").run(
    Date.now(),
    projectId,
    chapterIdx,
  );
}

function markUnresolved(db: Db, projectId: string, chapterIdx: number): void {
  db.prepare("UPDATE chapter SET status = 'needs_review', updated_at = ? WHERE project_id = ? AND chapter_idx = ?").run(
    Date.now(),
    projectId,
    chapterIdx,
  );
}

/**
 * 写后结算：抽状态 → 对契约/规则 → 有偏差就一次定点补写 → 复抽确认。
 * 补不平会回滚补丁并保留 needs_review，绝不带着未验证的修改往下走。
 */

/**
 * 数值直改：drift 里写着「积分：章纲写 500，正文为 -100」时，把本章所有显示这个错值的句子
 * 一次性改对，不再交给模型逐句挑。
 *
 * 为什么需要它：模型补丁每轮只改一处，同一章里出现两次「当前积分：-100」时，
 * 改完一处复抽仍读到另一处，于是每次都判「没对平」→ 回滚 → 永远卡在待处理。
 * 这里只动「指标名 + 冒号 + 数字」这种余额显示句，收支句、剧情句一概不碰。
 */
export function directNumberSweep(
  projectId: string,
  chapterIdx: number,
  drifts: SettleDrift[],
  db: Db,
): { applied: number; changed: boolean } {
  const DRIFT_RE = /^(.+?)：章纲写 (-?[\d.]+)%?，正文为 (-?[\d.]+)%?$/;
  // 同一章里「收支句写 91、余额句写 87」这种内部矛盾，也用同一套直改收掉。
  const ARITH_RE = /^数值算术：(.+?)：第 \d+ 章的收支写 (-?[\d.]+)，但同一章另有余额句写 (-?[\d.]+)/;
  const rows = drifts
    .map((d) => DRIFT_RE.exec(d.message) ?? ARITH_RE.exec(d.message))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ metric: m[1]!.trim(), want: m[2]!, got: m[3]! }));
  if (!rows.length) return { applied: 0, changed: false };

  const row = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { content: string } | undefined;
  if (!row?.content) return { applied: 0, changed: false };

  const lines = row.content.split("\n");
  const patches: PatchProposal[] = [];
  for (const target of rows) {
    const valueRe = new RegExp(`(${escapeRe(target.metric)}[^0-9\-\n]{0,10}?)(-?${escapeRe(target.got)})(?![0-9])`);
    for (const line of lines) {
      if (!valueRe.test(line)) continue;
      if (row.content.split(line).length - 1 !== 1) continue; // 整行不唯一就不猜位置
      const next = line.replace(valueRe, (_all, head: string) => `${head}${target.want}`);
      if (next === line) continue;
      patches.push({
        chapter: chapterIdx,
        find: line,
        replace: next,
        reason: `${target.metric} 按章纲对齐为 ${target.want}`,
      });
    }
  }
  if (!patches.length) return { applied: 0, changed: false };
  try {
    const res = applyPatches(projectId, patches.slice(0, 8), db, { note: `结算：${rows.map((r) => r.metric).join("/")} 数值直改` });
    return { applied: res.applied.length, changed: res.applied.length > 0 };
  } catch {
    return { applied: 0, changed: false };
  }
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PLAN_ITEM_RE = /^物品「(.+?)」：章纲写 (\S+?)，正文为 (\S+?)$/;
const PLAN_TASK_RE = /^任务「(.+?)」：章纲标为已完成，但正文没有出现这个任务$/;

/**
 * 章纲是计划、正文是事实。
 *
 * 「章纲写 used，正文为 destroyed」这类偏差，去改正文等于为了让计划成立而改已经发布的剧情，
 * 模型往往改不动（也没有唯一改法），每轮都以「补不平 → 回滚 → 待处理」收场。
 * 所以这类物品状态 / 任务完成度偏差一律反过来：拿正文回写章纲，正文一个字不动。
 *
 * 只处理这两类；数值类偏差仍走数值直改与定点补写（那才是正文算错）。
 */
export function reconcilePlanDrift(
  projectId: string,
  chapterIdx: number,
  drifts: SettleDrift[],
  db: Db,
): { fixed: number; left: SettleDrift[] } {
  const items: { name: string; status: string }[] = [];
  const tasks: string[] = [];
  const left: SettleDrift[] = [];
  for (const d of drifts) {
    const mi = PLAN_ITEM_RE.exec(d.message);
    if (mi) {
      items.push({ name: mi[1]!.trim(), status: mi[3]!.trim() });
      continue;
    }
    const mt = PLAN_TASK_RE.exec(d.message);
    if (mt) {
      tasks.push(mt[1]!.trim());
      continue;
    }
    left.push(d);
  }
  if (!items.length && !tasks.length) return { fixed: 0, left: drifts };

  const row = db
    .prepare(`SELECT contract_json FROM outline_contract WHERE project_id = ? AND scope = 'chapter' AND ref_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { contract_json: string } | undefined;
  if (!row?.contract_json) return { fixed: 0, left: drifts };

  let cc: {
    itemsAfter?: { name: string; status: string }[];
    taskProgress?: { key: string; status: string }[];
  };
  try {
    cc = JSON.parse(row.contract_json) as typeof cc;
  } catch {
    return { fixed: 0, left: drifts };
  }

  let fixed = 0;
  const itemsAfter = [...(cc.itemsAfter ?? [])];
  for (const want of items) {
    const hit = itemsAfter.find(
      (i) => i.name === want.name || i.name.includes(want.name) || want.name.includes(i.name),
    );
    if (!hit) {
      itemsAfter.push({ name: want.name, status: want.status });
      fixed += 1;
      continue;
    }
    if (hit.status === want.status) continue;
    hit.status = want.status;
    fixed += 1;
  }

  const taskProgress = [...(cc.taskProgress ?? [])];
  for (const key of tasks) {
    const hit = taskProgress.find((t) => t.key === key);
    if (!hit) {
      taskProgress.push({ key, status: "open" });
      fixed += 1;
      continue;
    }
    if (hit.status === "open") continue;
    hit.status = "open";
    fixed += 1;
  }
  if (!fixed) return { fixed: 0, left: drifts };

  try {
    db.prepare(
      `UPDATE outline_contract SET contract_json = ?, updated_at = ? WHERE project_id = ? AND scope = 'chapter' AND ref_idx = ?`,
    ).run(JSON.stringify({ ...cc, itemsAfter, taskProgress }), Date.now(), projectId, chapterIdx);
  } catch {
    return { fixed: 0, left: drifts };
  }
  return { fixed, left };
}

export async function settleChapter(
  projectId: string,
  chapterIdx: number,
  ctx: SettleContext = {},
  db: Db = ensureMigrated(),
): Promise<SettleResult> {
  const base = { chapterIdx, changed: false, before: [] as string[], after: [] as string[] };
  const finish = (r: SettleResult): SettleResult => {
    saveSettleResult(projectId, chapterIdx, r, db);
    return r;
  };

  // 状态卡是结算的前提；抽取失败只跳过，不阻断正文
  let state: Awaited<ReturnType<typeof extractChapterState>> = null;
  if (ctx.stateFresh) {
    // 调用方刚抽过（文本哈希一致才会走到这里），直接看库里有没有即可
    const row = db
      .prepare(`SELECT 1 AS x FROM chapter_state WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapterIdx);
    state = row ? ({} as unknown as Awaited<ReturnType<typeof extractChapterState>>) : null;
  } else {
    try {
      state = await extractChapterState(projectId, chapterIdx, db, { signal: ctx.signal });
    } catch {
      state = null;
    }
  }
  if (!state) {
    return finish({ ...base, status: "skipped", note: "状态卡不可用，无法结算" });
  }

  const drift = collectSettleDrift(projectId, chapterIdx, db);
  base.before = drift.map((d) => d.message);
  if (!drift.length) return finish({ ...base, status: "clean" });

  // 先做确定性算术对平：余额 = 上章末余额 + 本章明确收支，能算就不问模型
  let remaining = drift;
  let arithApplied = 0;
  const arith = applyArithmeticRepair(projectId, chapterIdx, db);
  if (arith.result?.applied.length) {
    arithApplied = arith.result.applied.length;
    try {
      const arithState = await extractChapterState(projectId, chapterIdx, db, { signal: ctx.signal, force: true });
      if (arithState) {
        remaining = collectSettleDrift(projectId, chapterIdx, db);
        if (!remaining.length) {
          markSettled(db, projectId, chapterIdx);
          ctx.onProgress?.(`第 ${chapterIdx} 章算术对平：${arithApplied} 处`);
          return finish({
            ...base,
            after: [],
            status: "settled",
            changed: true,
            note: `算术对平 ${arithApplied} 处（余额 = 上章末 + 本章收支）`,
          });
        }
        ctx.onProgress?.(
          `第 ${chapterIdx} 章算术对平 ${arithApplied} 处，仍有 ${remaining.length} 处偏差，尝试定点补写…`,
        );
      }
    } catch {
      // 复抽失败就保留算术修复，继续走模型补写
    }
  }

  // 数值直改：把「指标：错值」这类余额句一次性改成章纲值，不劳模型逐句挑
  if (remaining.length) {
    const sweep = directNumberSweep(projectId, chapterIdx, remaining, db);
    if (sweep.applied > 0) {
      try {
        const sweptState = await extractChapterState(projectId, chapterIdx, db, { signal: ctx.signal, force: true });
        if (sweptState) {
          remaining = collectSettleDrift(projectId, chapterIdx, db);
          if (!remaining.length) {
            markSettled(db, projectId, chapterIdx);
            ctx.onProgress?.(`第 ${chapterIdx} 章数值直改：${sweep.applied} 处`);
            return finish({
              ...base,
              after: [],
              status: "settled",
              changed: true,
              note: `数值直改 ${sweep.applied} 处（按章纲契约值，未动剧情句）`,
            });
          }
        }
      } catch {
        // 复抽失败就保留直改结果，继续走模型补写
      }
    }
  }

  // 章纲按正文对平：物品状态 / 任务完成度这类「计划与事实不一致」，改章纲不改正文
  if (remaining.length) {
    const plan = reconcilePlanDrift(projectId, chapterIdx, remaining, db);
    if (plan.fixed > 0) {
      remaining = collectSettleDrift(projectId, chapterIdx, db);
      if (!remaining.length) {
        markSettled(db, projectId, chapterIdx);
        ctx.onProgress?.(`第 ${chapterIdx} 章章纲按正文对平：${plan.fixed} 处`);
        return finish({
          ...base,
          after: [],
          status: "settled",
          changed: false,
          note: `章纲按正文对平 ${plan.fixed} 处（物品状态 / 任务完成度，正文未改）`,
        });
      }
      ctx.onProgress?.(`第 ${chapterIdx} 章章纲按正文对平 ${plan.fixed} 处，剩余 ${remaining.length} 处继续补写…`);
    }
  }

  const issue: AuditIssue = {
    severity: "error",
    type: "章末结算",
    chapters: [chapterIdx],
    description: remaining.map((d) => d.message).join("；"),
    suggestion: "把正文里与这些数值/状态相关的句子改成章纲契约值；只改相关句，不新增剧情。",
    evidence: remaining.flatMap((d) => d.evidence ?? []).slice(0, 4),
    source: "manual",
    fingerprint: `settle-${chapterIdx}`,
  };

  let result: Awaited<ReturnType<typeof fixIssueBySentence>>["result"] = null;
  let note: string | undefined;
  try {
    ctx.onProgress?.(`第 ${chapterIdx} 章结算：发现 ${drift.length} 处偏差，尝试定点补写…`);
    const fixed = await fixIssueBySentence(projectId, issue, db, {
      signal: ctx.signal,
      authorityBlock: renderStateBlock(projectId, chapterIdx, db),
    });
    result = fixed.result;
    note = fixed.note;
  } catch (e) {
    return finish({ ...base, status: "skipped", note: `结算调用失败：${(e as Error).message}` });
  }

  if (!result || !result.applied.length) {
    markUnresolved(db, projectId, chapterIdx);
    return finish({
      ...base,
      status: "unresolved",
      changed: arithApplied > 0,
      note: arithApplied
        ? `算术已对平 ${arithApplied} 处，剩余偏差需人工或整章重写`
        : (note ?? "模型没有给出可用的句子级补丁"),
    });
  }

  // 用补丁后的正文重抽状态卡，再对一次账
  let afterState: Awaited<ReturnType<typeof extractChapterState>> = null;
  try {
    afterState = await extractChapterState(projectId, chapterIdx, db, { signal: ctx.signal, force: true });
  } catch {
    afterState = null;
  }
  const after = afterState ? collectSettleDrift(projectId, chapterIdx, db).map((d) => d.message) : [];

  if (afterState && after.length === 0) {
    markSettled(db, projectId, chapterIdx);
    ctx.onProgress?.(`第 ${chapterIdx} 章已按契约对平：${drift.length} 处偏差 → 0`);
    return finish({ ...base, after, status: "settled", changed: true, note: note ?? `已按契约对平 ${drift.length} 处` });
  }

  // 没对平：回滚到补丁前，避免留下半套修改
  try {
    restoreChapters(projectId, result, db);
  } catch {
    // 回滚失败也要如实标记
  }
  try {
    db.prepare("DELETE FROM chapter_state WHERE project_id = ? AND chapter_idx = ?").run(projectId, chapterIdx);
    pruneItemsAtChapter(projectId, chapterIdx, db);
  } catch {
    // 状态卡稍后重建即可
  }
  markUnresolved(db, projectId, chapterIdx);
  const leftover = after.length ? after : drift.map((d) => d.message);
  return finish({
    ...base,
    after: leftover,
    status: "unresolved",
    changed: arithApplied > 0,
    note: `补写未能对平，已回滚：${leftover.slice(0, 2).join("；")}`,
  });
}
