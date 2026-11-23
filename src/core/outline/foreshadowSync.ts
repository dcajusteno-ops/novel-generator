import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { ulid } from "../util/id.ts";

/**
 * 把章纲里的伏笔动作回放到 foreshadow 表。
 *
 * 旧逻辑只在「章纲到期」时把 planned 改成 planted，从不读 foreshadow_ops_json，
 * 也从不落 payoff —— 于是全书检测会把明明已经回收的伏笔报成「到期未回收」。
 * 这里按章序重放 plant / advance / payoff：
 *   - 只更新已登记的伏笔（键名完全一致），不凭空创建新行；
 *   - payoff 写 paid_off + payoff_chapter，并补一条 foreshadow_event；
 *   - 未回收且已过 due_chapter 的标 overdue，临近 5 章的标 due_soon。
 * 幂等：重复执行不会重复写事件，也不会把人工标记的 paid_off / abandoned 改回去。
 */

export type ForeshadowAction = "plant" | "advance" | "payoff" | "abandon";

export interface ForeshadowOp {
  key: string;
  action: ForeshadowAction;
}

export interface ForeshadowSyncResult {
  /** 参与回放的章纲数 */
  chapters: number;
  /** 命中的已登记伏笔动作数（键名不匹配的不计） */
  matchedOps: number;
  /** 状态/回收章被改写的伏笔数 */
  updated: number;
  /** 本次因 payoff 转为 paid_off 的 key */
  paidOff: string[];
  /** 新写入的 foreshadow_event 条数 */
  events: number;
  /** 回放后仍未回收的伏笔数 */
  stillOpen: number;
}

interface ForeshadowRow {
  id: string;
  key: string;
  plant_chapter: number;
  due_chapter: number | null;
  payoff_chapter: number | null;
  status: string;
}

const TERMINAL = new Set(["paid_off", "abandoned"]);

/** 宽松提及：键名整体或任意 2 字片段出现在正文里 */
function mentions(text: string, key: string): boolean {
  if (!key) return true;
  if (text.includes(key)) return true;
  if (key.length < 2) return false;
  for (let i = 0; i + 2 <= key.length; i++) if (text.includes(key.slice(i, i + 2))) return true;
  return false;
}

function parseOps(raw: string | null): ForeshadowOp[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    const out: ForeshadowOp[] = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const key = (item as { key?: unknown }).key;
      const action = (item as { action?: unknown }).action;
      if (typeof key !== "string" || !key.trim()) continue;
      if (action !== "plant" && action !== "advance" && action !== "payoff" && action !== "abandon") continue;
      out.push({ key: key.trim(), action });
    }
    return out;
  } catch {
    return [];
  }
}

export function syncForeshadowStatus(
  projectId: string,
  opts: { throughChapter?: number; db?: Db } = {},
): ForeshadowSyncResult {
  const db = opts.db ?? ensureMigrated();
  const through = opts.throughChapter ?? Number.MAX_SAFE_INTEGER;

  const rows = db
    .prepare(
      `SELECT id, key, plant_chapter, due_chapter, payoff_chapter, status
         FROM foreshadow WHERE project_id = ?`,
    )
    .all(projectId) as unknown as ForeshadowRow[];
  const byKey = new Map(rows.map((r) => [r.key, r]));

  const outlines = db
    .prepare(
      `SELECT chapter_idx, foreshadow_ops_json FROM outline_chapter
        WHERE project_id = ? AND chapter_idx <= ?
        ORDER BY chapter_idx`,
    )
    .all(projectId, through) as unknown as { chapter_idx: number; foreshadow_ops_json: string | null }[];

  const result: ForeshadowSyncResult = {
    chapters: outlines.length,
    matchedOps: 0,
    updated: 0,
    paidOff: [],
    events: 0,
    stillOpen: 0,
  };
  if (rows.length === 0 || outlines.length === 0) {
    result.stillOpen = rows.filter((r) => !TERMINAL.has(r.status)).length;
    return result;
  }

  // 已写正文：payoff 只有在该章正文确实写到这条伏笔时才成立；
  // 只排了章纲、正文还没写的回收章不能提前标 paid_off。
  const written = new Map<number, string>();
  try {
    const chs = db
      .prepare(`SELECT chapter_idx, content FROM chapter WHERE project_id = ? AND chapter_idx <= ? AND word_count > 200`)
      .all(projectId, through) as unknown as { chapter_idx: number; content: string }[];
    for (const c of chs) written.set(c.chapter_idx, c.content);
  } catch {
    /* 读不到正文时退回旧的纯章纲回放 */
  }

  // 回放后的目标状态先算在内存里，避免中途留下半套状态
  const desired = new Map<string, { status: string; payoff: number | null }>();
  for (const r of rows) desired.set(r.key, { status: r.status, payoff: r.payoff_chapter });

  let lastChapter = 0;
  for (const oc of outlines) {
    lastChapter = oc.chapter_idx;
    for (const op of parseOps(oc.foreshadow_ops_json)) {
      const row = byKey.get(op.key);
      if (!row) continue; // 键名不一致不猜，避免把新线索硬塞进旧伏笔
      result.matchedOps++;
      const cur = desired.get(row.key)!;
      if (cur.status === "abandoned") continue;
      if (op.action === "abandon") {
        cur.status = "abandoned";
        cur.payoff = cur.payoff ?? oc.chapter_idx;
        continue;
      }
      if (op.action === "payoff") {
        // 正文已写：必须在本章正文里写到这条伏笔才允许回收；否则降级为推进
        const text = written.get(oc.chapter_idx);
        if (text && text.length > 200 && !mentions(text, op.key)) {
          if (cur.status !== "paid_off") cur.status = cur.status === "planned" ? "planted" : "developing";
          continue;
        }
        // 回收是最强的终态：即使之前是 planned 也直接 paid_off
        cur.status = "paid_off";
        cur.payoff = cur.payoff == null ? oc.chapter_idx : Math.min(cur.payoff, oc.chapter_idx);
        continue;
      }
      if (cur.status === "paid_off") continue; // 同一 key 的后续线索不再把已回收的伏笔拉回进行中
      if (op.action === "plant") {
        if (cur.status === "planned") cur.status = "planted";
      } else {
        cur.status = cur.status === "planned" ? "planted" : "developing";
      }
    }
  }

  // 时间派生：只对未到终态的伏笔
  for (const r of rows) {
    const cur = desired.get(r.key)!;
    if (TERMINAL.has(cur.status)) continue;
    if (r.due_chapter == null) continue;
    if (r.due_chapter <= lastChapter) cur.status = "overdue";
    else if (r.due_chapter <= lastChapter + 5) cur.status = "due_soon";
  }

  const now = Date.now();
  tx(db, () => {
    const upd = db.prepare(
      `UPDATE foreshadow SET status = ?, payoff_chapter = ?, updated_at = ? WHERE id = ?`,
    );
    const hasEvent = db.prepare(
      `SELECT 1 AS hit FROM foreshadow_event
        WHERE foreshadow_id = ? AND chapter_idx = ? AND action = ? LIMIT 1`,
    );
    const insEvent = db.prepare(
      `INSERT INTO foreshadow_event (id, foreshadow_id, chapter_idx, action, quote, created_at)
       VALUES (?, ?, ?, 'payoff', NULL, ?)`,
    );

    for (const r of rows) {
      const cur = desired.get(r.key)!;
      if (cur.status === r.status && cur.payoff === r.payoff_chapter) continue;
      upd.run(cur.status, cur.payoff, now, r.id);
      result.updated++;
      if (cur.status === "paid_off" && r.status !== "paid_off") {
        result.paidOff.push(r.key);
        if (cur.payoff != null && !hasEvent.get(r.id, cur.payoff, "payoff")) {
          insEvent.run(ulid(), r.id, cur.payoff, now);
          result.events++;
        }
      }
      r.status = cur.status;
      r.payoff_chapter = cur.payoff;
    }
  });

  result.stillOpen = rows.filter((r) => !TERMINAL.has(r.status)).length;
  return result;
}

/**
 * 反过来补齐：章纲里 plant 了、但 foreshadow 表里没登记的 key，补一行。
 *
 * 之前只有「全书大纲」和「开篇取 canon」会建 foreshadow 行，而章纲/开篇方案是模型
 * 自己起 key 的——两边措辞一旦不同，就出现「章纲埋了、计划里没有」或反过来的假偏差。
 * 这里以章纲为准把缺的行补上，plant_chapter 取第一次 plant 的章，due 留空（后续由
 * 大纲重排或人工补）。幂等：已有同名 key 不动。
 */
export function registerOutlineForeshadows(
  projectId: string,
  db: Db = ensureMigrated(),
): { created: number; scanned: number } {
  const rows = db
    .prepare(
      `SELECT chapter_idx, foreshadow_ops_json FROM outline_chapter
        WHERE project_id = ? ORDER BY chapter_idx`,
    )
    .all(projectId) as { chapter_idx: number; foreshadow_ops_json: string | null }[];
  const known = new Set(
    (db.prepare(`SELECT key FROM foreshadow WHERE project_id = ?`).all(projectId) as { key: string }[]).map((r) =>
      r.key.trim(),
    ),
  );
  const firstPlant = new Map<string, number>();
  for (const row of rows) {
    let ops: ForeshadowOp[] = [];
    try {
      ops = JSON.parse(row.foreshadow_ops_json ?? "[]") as ForeshadowOp[];
    } catch {
      ops = [];
    }
    for (const op of ops) {
      const key = (op.key ?? "").trim();
      if (!key || op.action !== "plant") continue;
      if (!firstPlant.has(key)) firstPlant.set(key, row.chapter_idx);
    }
  }
  let created = 0;
  const now = Date.now();
  for (const [key, chapterIdx] of firstPlant) {
    if (known.has(key)) continue;
    db.prepare(
      `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 'small', 'planned', '由章纲补齐（模型自己起的 key）', ?, ?)`,
    ).run(ulid(), projectId, key, key, chapterIdx, now, now);
    known.add(key);
    created += 1;
  }
  return { created, scanned: rows.length };
}
