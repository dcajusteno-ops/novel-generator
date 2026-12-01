import crypto from "node:crypto";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import type { AuditIssue } from "../audit/audit.ts";
import { listStoryFacts } from "../story/facts.ts";
import type { ChapterContract } from "../outline/contract.ts";

/**
 * 事实账本对账（P1 延伸）：不再让模型整章重读，而是拿已经登记的事实做确定性核对。
 *
 * 只报「账本之间互相矛盾」的三类：
 *  - 人物：一个人的别名撞上另一个人的本名/别名；
 *  - 物品：状态机先 destroyed/lost/used，后面又 held，且正文没写找回/修复/赎回；
 *  - 任务：同一个任务在多个章被标记 done，后一章没有重新开启的说明。
 *
 * 规则判定不了、需要读正文判断的（角色知道不该知道的事、动机跳变），仍交给 LLM 候选检测。
 */

// 「复得」不只靠找回：打印件、复印件、备份盘这类东西，正文里重新打印/复印/拷贝出来
// 就是一次合法的重新获得。第 125 章写的「先拷进 U 盘，再点打印……这次她自己留」就是这种，
// 以前只认「找回/拿回」，于是改好的正文也会被一直判成物品复活。
const REACQUIRE_RE =
  /找回|拿回|取回|夺回|抢回|捡回|赎回|归还|修复|重铸|重炼|补好|粘好|换新|重新得到|再次得到|收到|买下|买回|接回|带回|恢复如初|重新打印|又打印|再打印|补印|重印|复印|翻印|拷贝|拷进|拷到|复制一份|扫描|拍照留底|重做一份|再做一份|做了一份新的/;
const REOPEN_RE = /重新开启|再次开启|重置|新一轮|下一个任务|又接到|还没完成|尚未完成/;

/** 把 [59,60,72,73,74,75] 切成 [[59,60],[72,73,74,75]]；连续段数 = 真实的完成次数 */
function countRuns(chapters: number[]): number {
  const sorted = [...new Set(chapters)].sort((a, b) => a - b);
  let runs = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || sorted[i] !== sorted[i - 1] + 1) runs += 1;
  }
  return runs;
}

// 「used」常被抽成「用了一次」，对法宝/工具是正常复用，不算终态；只认毁灭与丢失。
const TERMINAL = new Set(["destroyed", "lost"]);

interface ItemPoint {
  chapter: number;
  status: string;
  holder?: string;
  quote?: string;
}

interface ChapterStateRow {
  chapter_idx: number;
  state_json: string;
}

function makeIssue(params: {
  kind: string;
  type: string;
  key: string;
  chapters: number[];
  severity: "error" | "warn" | "info";
  description: string;
  suggestion: string;
  evidence?: { chapter: number; quote: string }[];
}): AuditIssue {
  const chapters = [...new Set(params.chapters)].sort((a, b) => a - b);
  const idKey = `${params.kind}|${params.key}|${chapters.join(",")}`;
  const id = `fact-${crypto.createHash("sha1").update(idKey).digest("hex").slice(0, 16)}`;
  return {
    severity: params.severity,
    type: params.type,
    chapters,
    description: params.description,
    suggestion: params.suggestion,
    source: "rule",
    evidence: (params.evidence ?? []).map((e) => ({ chapter: e.chapter, quote: e.quote.slice(0, 200) })),
    fingerprint: idKey,
    id,
    evidenceComplete: true,
  } as AuditIssue;
}

const textHash = (text: string): string => crypto.createHash("sha1").update(text).digest("hex");

function loadStates(projectId: string, db: Db): ChapterStateRow[] {
  let rows: (ChapterStateRow & { text_hash: string })[] = [];
  try {
    rows = db
      .prepare(`SELECT chapter_idx, state_json, text_hash FROM chapter_state WHERE project_id = ? ORDER BY chapter_idx`)
      .all(projectId) as unknown as typeof rows;
  } catch {
    return [];
  }
  // 正文改过而状态卡没重抽的就是过期数据；拿它对账会报「改稿也修不好」的冲突
  const fresh: ChapterStateRow[] = [];
  for (const r of rows) {
    const content = chapterText(projectId, r.chapter_idx, db);
    if (!content) continue;
    if (textHash(content) !== r.text_hash) continue;
    fresh.push({ chapter_idx: r.chapter_idx, state_json: r.state_json });
  }
  return fresh;
}

/** 这一章的状态卡是否与当前正文一致；不一致（改稿后未重抽）返回 null */
function freshStateAt(
  projectId: string,
  chapter: number,
  db: Db,
): { items?: { name?: string; status?: string }[] } | null {
  try {
    const row = db
      .prepare(`SELECT state_json, text_hash FROM chapter_state WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapter) as unknown as { state_json: string; text_hash: string } | undefined;
    if (!row) return null;
    const content = chapterText(projectId, chapter, db);
    if (!content || textHash(content) !== row.text_hash) return null;
    return JSON.parse(row.state_json) as { items?: { name?: string; status?: string }[] };
  } catch {
    return null;
  }
}

function itemTimeline(states: ChapterStateRow[]): Map<string, ItemPoint[]> {
  const map = new Map<string, ItemPoint[]>();
  for (const row of states) {
    let parsed: { items?: { name?: string; status?: string; holder?: string; quote?: string }[] } = {};
    try {
      parsed = JSON.parse(row.state_json) as typeof parsed;
    } catch {
      continue;
    }
    for (const it of parsed.items ?? []) {
      if (!it?.name || !it.status) continue;
      const list = map.get(it.name) ?? [];
      list.push({ chapter: row.chapter_idx, status: it.status, holder: it.holder, quote: it.quote });
      map.set(it.name, list);
    }
  }
  return map;
}

function chapterText(projectId: string, chapter: number, db: Db): string {
  const row = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapter) as unknown as { content?: string } | undefined;
  return row?.content ?? "";
}

/** 物品状态机：先毁灭/丢失/用掉，后面又持有，且正文没写找回 */
function auditItems(projectId: string, states: ChapterStateRow[], db: Db, from: number, to: number): AuditIssue[] {
  const out: AuditIssue[] = [];
  for (const [name, points] of itemTimeline(states)) {
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const cur = points[i];
      if (!TERMINAL.has(prev.status) || cur.status !== "held") continue;
      // 同一章里出现「这件毁了、那件还在」多半是同类不同个体（记忆碎片·第一段/第二段），不判矛盾
      if (prev.chapter === cur.chapter) continue;
      if (cur.chapter < from || cur.chapter > to) continue;
      const body = chapterText(projectId, cur.chapter, db);
      if (REACQUIRE_RE.test(body)) continue;
      out.push(
        makeIssue({
          kind: "item",
          type: "物品",
          key: `${name}:resurrect`,
          chapters: [prev.chapter, cur.chapter],
          severity: "error",
          description: `物品「${name}」在第 ${prev.chapter} 章是 ${prev.status}，第 ${cur.chapter} 章又变成 held，正文没写找回/修复/赎回。`,
          suggestion: `要么在第 ${cur.chapter} 章补一句它怎么回到手里的，要么把它改成与第 ${prev.chapter} 章一致的状态。`,
          evidence: [
            ...(prev.quote ? [{ chapter: prev.chapter, quote: prev.quote }] : []),
            ...(cur.quote ? [{ chapter: cur.chapter, quote: cur.quote }] : []),
          ],
        }),
      );
    }
  }
  return out;
}

/** 任务重复完成：同一任务在多个章标记 done，后一章没有重新开启说明 */
function auditTasks(projectId: string, db: Db, from: number, to: number): AuditIssue[] {
  let rows: { ref_idx: number; contract_json: string }[] = [];
  try {
    rows = db
      .prepare(`SELECT ref_idx, contract_json FROM outline_contract WHERE project_id = ? AND scope = 'chapter' ORDER BY ref_idx`)
      .all(projectId) as unknown as typeof rows;
  } catch {
    return [];
  }
  const doneChapters = new Map<string, number[]>();
  for (const row of rows) {
    let cc: ChapterContract | null = null;
    try {
      cc = JSON.parse(row.contract_json) as ChapterContract;
    } catch {
      continue;
    }
    for (const t of cc.taskProgress ?? []) {
      if (t.status !== "done") continue;
      const list = doneChapters.get(t.key) ?? [];
      list.push(row.ref_idx);
      doneChapters.set(t.key, list);
    }
  }
  const out: AuditIssue[] = [];
  for (const [key, chapters] of doneChapters) {
    if (chapters.length < 2) continue;
    // 连续章标 done 是章纲 stateAfter 的常见写法（上一章完成、下一章还带着 done），
    // 属于同一次完成的重复登记，不是正文里完成了两次。只有中间断开的重复完成才判矛盾。
    if (countRuns(chapters) < 2) continue;
    const later = chapters[chapters.length - 1];
    if (later < from || later > to) continue;
    const body = chapterText(projectId, later, db);
    if (REOPEN_RE.test(body)) continue;
    out.push(
      makeIssue({
        kind: "task",
        type: "任务",
        key: `${key}:double-done`,
        chapters,
        severity: "error",
        description: `任务「${key}」在第 ${chapters.join("、")} 章都被标记为完成，后一章没有重新开启或未完成的说明。`,
        suggestion: `只保留一次完成；如果确实是新任务，请换个任务名，或在第 ${later} 章开头写明它是新一轮。`,
      }),
    );
  }
  return out;
}

/** 人物别名/本名互相冲突 */
function auditPeople(projectId: string, db: Db): AuditIssue[] {
  const people = listStoryFacts(projectId, db, "person");
  if (people.length < 2) return [];
  const owners = new Map<string, Set<string>>();
  for (const p of people) {
    const names = [p.key, ...((Array.isArray(p.value.aliases) ? p.value.aliases : []) as string[])];
    for (const n of names) {
      const name = String(n).trim();
      if (!name) continue;
      const set = owners.get(name) ?? new Set<string>();
      set.add(p.key);
      owners.set(name, set);
    }
  }
  const out: AuditIssue[] = [];
  for (const [name, set] of owners) {
    if (set.size < 2) continue;
    const who = [...set];
    const hits = db
      .prepare(`SELECT chapter_idx FROM chapter WHERE project_id = ? AND content LIKE ? ORDER BY chapter_idx LIMIT 3`)
      .all(projectId, `%${name}%`) as unknown as { chapter_idx: number }[];
    out.push(
      makeIssue({
        kind: "person",
        type: "人物",
        key: `${name}:alias-conflict`,
        chapters: hits.map((h) => h.chapter_idx),
        severity: "warn",
        description: `「${name}」同时被登记为 ${who.join(" 与 ")} 的名字/别名，正文里容易写成同一个人。`,
        suggestion: `确认「${name}」只属于一个角色；另一个角色的别名请换掉。`,
        evidence: [],
      }),
    );
  }
  return out;
}

/** 物品清单对账：用 story_fact 的跨章 history 覆盖「中间章没抽到这件物品」的缺口 */
function auditInventory(projectId: string, db: Db, from: number, to: number): AuditIssue[] {
  let rows: { key: string; value_json: string }[] = [];
  try {
    rows = db
      .prepare(`SELECT key, value_json FROM story_fact WHERE project_id = ? AND kind = 'item'`)
      .all(projectId) as unknown as typeof rows;
  } catch {
    return [];
  }
  const out: AuditIssue[] = [];
  for (const row of rows) {
    let value: { history?: { chapter: number; status: string; holder?: string | null }[] } = {};
    try {
      value = JSON.parse(row.value_json) as typeof value;
    } catch {
      continue;
    }
    const history = (value.history ?? []).filter((h) => Number.isFinite(h.chapter)).sort((a, b) => a.chapter - b.chapter);
    for (let i = 1; i < history.length; i++) {
      const prev = history[i - 1]!;
      const cur = history[i]!;
      if (!TERMINAL.has(prev.status) || cur.status !== "held") continue;
      if (prev.chapter === cur.chapter) continue;
      if (cur.chapter < from || cur.chapter > to) continue;
      // 从丢失到复得之间的任意一章写了找回，就算解释过
      let explained = false;
      for (let ch = prev.chapter + 1; ch <= cur.chapter; ch++) {
        if (REACQUIRE_RE.test(chapterText(projectId, ch, db))) {
          explained = true;
          break;
        }
      }
      if (explained) continue;
      // 当前章的状态卡必须与正文一致、且确实写着这件物品还在手上；
      // 否则这条 history 是旧正文的残影（改稿后正文里已经没有这件东西），不能报矛盾
      const curState = freshStateAt(projectId, cur.chapter, db);
      const stillHeld = curState?.items?.some((it) => it?.name === row.key && it?.status === "held") ?? false;
      if (!stillHeld) continue;
      out.push(
        makeIssue({
          kind: "item",
          type: "物品",
          key: `${row.key}:resurrect`,
          chapters: [prev.chapter, cur.chapter],
          severity: "error",
          description: `物品「${row.key}」在第 ${prev.chapter} 章是 ${prev.status}，第 ${cur.chapter} 章又持有，中间章节没有找回/修复/赎回。`,
          suggestion: `在第 ${prev.chapter}–${cur.chapter} 章之间补一句它怎么回来的，或把它改成与之前一致的状态。`,
          evidence: [],
        }),
      );
    }
  }
  return out;
}

export function auditFacts(projectId: string, db: Db = ensureMigrated(), opts: { from?: number; to?: number } = {}): AuditIssue[] {
  const from = opts.from ?? 1;
  const to = opts.to ?? 99999;
  const states = loadStates(projectId, db);
  const merged = [
    ...auditItems(projectId, states, db, from, to),
    ...auditInventory(projectId, db, from, to),
    ...auditTasks(projectId, db, from, to),
    ...auditPeople(projectId, db),
  ];
  // 同一件物品/同一个任务/同一个人只留一条（取最早报出的那条）
  const seen = new Set<string>();
  const nameOf = (i: AuditIssue): string => {
    const m = /(?:物品|任务)「(.+?)」/.exec(i.description);
    if (m) return `${i.type}|${m[1]}`;
    const p = /「(.+?)」同时被登记/.exec(i.description);
    if (p) return `人物|${p[1]}`;
    return `${i.type}|${i.id ?? i.description}`;
  };
  return merged.filter((i) => {
    const k = nameOf(i);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
