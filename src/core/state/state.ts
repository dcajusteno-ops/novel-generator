import { z } from "zod";
import { itemStatusSchema } from "../schema/tolerant.ts";
import { createHash } from "node:crypto";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { pruneItemsAtChapter } from "./itemHistory.ts";
import type { JobProgress } from "../jobs/runner.ts";

/**
 * 状态卡：每写完一章，从正文里抽一份「当前状态」。
 *
 * 跨章矛盾的根因不是模型笨，而是下一次生成时它只能看到上一章末尾 700 字 +
 * 335 字摘要——积分、阶位、物品在谁手里、还剩几个时辰，全靠猜。状态卡把
 * 这些硬事实显式带到下一章，并要求模型不得无故改回旧值。
 */

const numberSchema = z.object({
  metric: z.string().min(1).max(20),
  value: z.number(),
  quote: z.string().min(2).max(120),
});

const itemSchema = z.object({
  name: z.string().min(1).max(30),
  status: itemStatusSchema,
  holder: z.string().max(30).optional(),
  quote: z.string().min(2).max(120),
});

const factSchema = z.object({
  kind: z.string().min(1).max(20),
  key: z.string().min(1).max(40),
  value: z.string().min(1).max(200),
  quote: z.string().min(2).max(160),
});

export const extractSchema = z.object({
  numbers: z.array(numberSchema).max(6).default([]),
  items: z.array(itemSchema).max(12).default([]),
  rank: z.string().max(30).optional(),
  location: z.string().max(40).optional(),
  timeLeft: z.array(z.object({ what: z.string().min(1).max(30), at: z.string().min(1).max(60) })).max(3).default([]),
  threads: z.array(z.string().min(2).max(60)).max(3).default([]),
  facts: z.array(factSchema).max(5).default([]),
});

export type ChapterState = z.infer<typeof extractSchema>;

const MAX_LOOKBACK = 12;
const MAX_BLOCK = 800;

function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function chapterContent(projectId: string, chapterIdx: number, db: Db): string | null {
  const row = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { content: string } | undefined;
  return row?.content?.trim() ? row.content : null;
}

function quoteOk(content: string, quote: string): boolean {
  const q = quote.trim();
  return q.length >= 2 && content.includes(q);
}

export function numberInQuote(value: number, quote: string): boolean {
  const clean = quote.replace(/[,，\s]/g, "");
  if (clean.includes(String(value)) || clean.includes(String(Math.abs(value)))) return true;
  // 中文数字：账户里还剩十二万积分 / 四百五 / 一千二
  for (const run of clean.match(/[零一二三四五六七八九十百千万亿两]+/g) ?? []) {
    for (const n of cnNumbers(run)) {
      if (n === Math.abs(value)) return true;
      if (value !== 0 && Math.abs(n - Math.abs(value)) / Math.abs(value) <= 0.01) return true;
    }
  }
  return false;
}

const CN_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNIT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/** 解析中文数字，返回「书面读法」和「口语省略读法」两种可能值 */
export function cnNumbers(run: string): number[] {
  const out = new Set<number>();
  const standard = parseCnStandard(run);
  if (standard !== null) out.add(standard);

  // 口语：四百五 = 450、一千二 = 1200、两万五 = 25000
  const last = run.at(-1) ?? "";
  const prev = run.at(-2) ?? "";
  const tailMult = prev === "万" ? 1000 : prev === "亿" ? 10000000 : CN_UNIT[prev] !== undefined ? CN_UNIT[prev] / 10 : undefined;
  if (CN_DIGIT[last] !== undefined && tailMult !== undefined && run.length >= 3) {
    const base = parseCnStandard(run.slice(0, -1));
    if (base !== null) out.add(base + CN_DIGIT[last] * tailMult);
  }
  return [...out];
}

function parseCnStandard(s: string): number | null {
  let total = 0;
  let section = 0;
  let num = 0;
  let seen = false;
  for (const ch of s) {
    if (CN_DIGIT[ch] !== undefined) {
      num = CN_DIGIT[ch];
      seen = true;
    } else if (CN_UNIT[ch] !== undefined) {
      section += (num || 1) * CN_UNIT[ch];
      num = 0;
      seen = true;
    } else if (ch === "万" || ch === "亿") {
      const base = (section + num) * (ch === "万" ? 10000 : 100000000);
      total += base;
      section = 0;
      num = 0;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + section + num : null;
}

/** 从一章正文抽取状态并落库；同一 hash 不重复抽 */
export async function extractChapterState(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal; force?: boolean } = {},
): Promise<ChapterState | null> {
  const content = chapterContent(projectId, chapterIdx, db);
  if (!content || content.length < 300) return null;
  const textHash = hashText(content);

  if (!opts.force) {
    const cached = db
      .prepare(`SELECT chapter_id, text_hash, state_json FROM chapter_state WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapterIdx) as unknown as
      | { chapter_id: string; text_hash: string; state_json: string }
      | undefined;
    if (cached?.text_hash === textHash) {
      try {
        return JSON.parse(cached.state_json) as ChapterState;
      } catch {
        /* 坏数据重抽 */
      }
    }
  }

  const chapterId = db
    .prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { id: string } | undefined;
  if (!chapterId) return null;

  const cfg = requireLlm(db);
  const stage = `state.extract.${chapterIdx}`;
  const { value } = await callJson({
    cfg,
    schema: extractSchema,
    stage,
    maxTokens: 1000,
    temperature: 0,
    timeoutMs: 150_000,
    repairs: 1,
    signal: opts.signal,
    system: [
      "你是这本书的状态记录员。从这一章正文里抽取「写下一章时必须延续的硬事实」。",
      "只记录本章明确写出、已经发生的事实；不要推测、不要补全、不要写计划。",
      "numbers：关键数值（积分/余额/寿命/融合度/清醒度/意识稳定性/完整度/污染率/修正值等），value 必须是正文里明确出现的当前余额，不是变化量；正文用中文数字（十二万 / 四百五 / 一千二）时也要换算成阿拉伯数字填进 value，quote 保留原文。",
      "items：重要物品/道具/凭证的当前状态：held（在某人手里）/lost（遗失）/used（已消耗）/destroyed（已损毁）/unknown。",
      "rank：主角当前阶位/等级（本章明确写出的）；location：本章结束时的位置。",
      "timeLeft：有明确期限的倒计时（what=事件，at=剩余时间/截止点）。",
      "threads：本章新抛出但尚未解决的悬念，最多 3 条，每条一句话。",
      "facts：本章首次明确、以后不能写错的事实（身份/称呼/世界规则），最多 5 条。",
      "quote 必须是正文原句，逐字复制 8–80 字，用于核对；找不到原句就不要输出这一条。",
      "没有的字段给空数组/省略。只输出 JSON。",
      '【输出格式】{"numbers":[{"metric":"积分","value":120000,"quote":"账户里还剩十二万积分"}],"items":[{"name":"镇魂玺","status":"held","holder":"萧煜","quote":"镇魂玺被他收进袖中"}],"rank":"熟练","location":"皇城地牢","timeLeft":[{"what":"副本关闭","at":"六个时辰"}],"threads":["皇帝为何突然改口"],"facts":[{"kind":"称呼","key":"皇帝","value":"称主角为萧煜","quote":"皇帝忽然唤他萧煜"}]}',
    ].join("\n"),
    user: [`【第 ${chapterIdx} 章正文】`, content.slice(0, 12000)].join("\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
    },
  });

  // 逐条回正文核对：模型编出来的数字/物品/原句一律丢弃
  const state = groundState(content, value);
  persistState(projectId, chapterIdx, state, content, db);
  return state;
}

/** 把模型输出的状态字段逐条对照正文，只保留能落到原句上的 */
export function groundState(content: string, value: z.infer<typeof extractSchema>): ChapterState {
  const numbers = (value.numbers ?? []).filter((n) => quoteOk(content, n.quote) && numberInQuote(n.value, n.quote)).slice(0, 6);
  const items = (value.items ?? []).filter((i) => quoteOk(content, i.quote)).slice(0, 12);
  const rank = value.rank && content.includes(value.rank.trim()) ? value.rank.trim().slice(0, 30) : undefined;
  const location = value.location && content.includes(value.location.trim()) ? value.location.trim().slice(0, 40) : undefined;
  const timeLeft = (value.timeLeft ?? []).filter((t) => content.includes(t.at.trim())).slice(0, 3);
  const facts = (value.facts ?? []).filter((f) => quoteOk(content, f.quote)).slice(0, 5);
  const threads = (value.threads ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 3);
  return { numbers, items, rank, location, timeLeft, threads, facts };
}

/** 物品名归一：把「转账记录U盘」对到登记的「U盘」，避免同一物品断成两件 */
function canonicalItemNames(projectId: string, state: ChapterState, db: Db): ChapterState {
  let keys: string[] = [];
  try {
    const rows = db
      .prepare(`SELECT key FROM story_fact WHERE project_id = ? AND kind = 'item'`)
      .all(projectId) as unknown as { key: string }[];
    keys = rows.map((r) => r.key).filter((k) => k.length >= 2);
  } catch {
    return state;
  }
  if (!keys.length) return state;
  const core = (name: string) => name.replace(/[（(][^）)]*[）)]/g, "").trim();
  const resolve = (name: string): string => {
    const c = core(name);
    // 「记忆碎片·第一段」「第二段记忆碎片」是同一类物品的不同个体，不做归一
    if (/第[一二三四五六七八九十\d]+[段件份张]|之[一二三四五六七八九十]|卷[一二三四五六七八九十\d]/.test(c)) return name;
    let best: { key: string; len: number } | null = null;
    for (const key of keys) {
      if (c === key) return key;
      if (c.includes(key) || key.includes(c)) {
        if (!best || key.length > best.len) best = { key, len: key.length };
      }
    }
    return best?.key ?? name;
  };
  return { ...state, items: state.items.map((it) => ({ ...it, name: resolve(it.name) })) };
}

/** 物品清单登记：不只记「本章变化」，把每章出现的物品都进 story_fact 的 history，供跨章对账 */
function registerItems(
  projectId: string,
  chapterIdx: number,
  items: ChapterState["items"],
  db: Db,
): void {
  try {
    const ready = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='story_fact'`).get();
    if (!ready) return;
    // 每次落卡前先清掉这一章的历史残影：正文重写后消失的物品不会自己从 history 里退场，
    // 不清就会一直和上一章的 lost 状态打架，变成「一键修复」也修不好的物品复活冲突。
    pruneItemsAtChapter(projectId, chapterIdx, db);
    const t = now();
    for (const it of items) {
      const row = db
        .prepare(`SELECT value_json FROM story_fact WHERE project_id = ? AND kind = 'item' AND key = ?`)
        .get(projectId, it.name) as unknown as { value_json: string } | undefined;
      let value: Record<string, unknown> = {};
      if (row) {
        try {
          value = JSON.parse(row.value_json) as Record<string, unknown>;
        } catch {
          value = {};
        }
      }
      const history = Array.isArray(value.history)
        ? (value.history as { chapter: number; status: string; holder?: string | null }[])
        : [];
      const entry = { chapter: chapterIdx, status: it.status, holder: it.holder ?? null };
      const at = history.findIndex((h) => h.chapter === chapterIdx);
      if (at >= 0) history[at] = entry;
      else history.push(entry);
      history.sort((a, b) => a.chapter - b.chapter);
      const trimmed = history.slice(-20);
      db.prepare(
        `INSERT INTO story_fact (id, project_id, kind, key, value_json, chapter_idx, locked, source, created_at, updated_at)
         VALUES (?, ?, 'item', ?, ?, ?, 1, 'state', ?, ?)
         ON CONFLICT(project_id, kind, key) DO UPDATE SET
           value_json = excluded.value_json,
           chapter_idx = max(story_fact.chapter_idx, excluded.chapter_idx),
           updated_at = excluded.updated_at`,
      ).run(
        ulid(),
        projectId,
        it.name,
        JSON.stringify({
          ...value,
          history: trimmed,
          firstChapter: trimmed.length ? trimmed[0]!.chapter : chapterIdx,
          lastChapter: chapterIdx,
          lastStatus: it.status,
        }),
        chapterIdx,
        t,
        t,
      );
    }
  } catch {
    /* 清单登记失败不影响正文派生 */
  }
}

/** 状态卡与事实落库（摘要合并场景复用） */
export function persistState(projectId: string, chapterIdx: number, state: ChapterState, content: string, db: Db): boolean {
  const chapterId = db
    .prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { id: string } | undefined;
  if (!chapterId) return false;
  // 物品名归一：模型常写「U盘（顾衍之账户流水）」「转账记录U盘」，先对到全书事实里的登记名，
  // 否则同一条物品状态机在相邻章之间会断成两件东西，对账必然漏。
  const canonical = canonicalItemNames(projectId, state, db);
  const textHash = hashText(content);
  const t = now();
  tx(db, () => {
    db.prepare(
      `INSERT INTO chapter_state (chapter_id, project_id, chapter_idx, state_json, text_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(chapter_id) DO UPDATE SET
         state_json = excluded.state_json, text_hash = excluded.text_hash, created_at = excluded.created_at`,
    ).run(chapterId.id, projectId, chapterIdx, JSON.stringify(canonical), textHash, t);
    registerItems(projectId, chapterIdx, canonical.items, db);
    for (const f of state.facts) {
      db.prepare(
        `INSERT INTO chapter_fact (id, project_id, chapter_idx, kind, key, value_json, quote, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, kind, key) DO UPDATE SET
           chapter_idx = excluded.chapter_idx, value_json = excluded.value_json,
           quote = excluded.quote, created_at = excluded.created_at`,
      ).run(ulid(), projectId, chapterIdx, f.kind, f.key, JSON.stringify({ value: f.value }), f.quote, t);
    }
  });
  return true;
}

export interface MergedState {
  throughChapter: number;
  numbers: { metric: string; value: number; chapter: number }[];
  items: { name: string; status: string; holder?: string; chapter: number }[];
  rank?: string;
  location?: string;
  timeLeft: { what: string; at: string }[];
  threads: string[];
}

/** 取第 chapterIdx 章开写前的状态：向前最多 12 章，逐指标取最近值，物品按章序合并状态机 */
export function getStateBefore(projectId: string, chapterIdx: number, db: Db = ensureMigrated()): MergedState | null {
  const rows = db
    .prepare(
      `SELECT chapter_idx, state_json, text_hash FROM chapter_state
        WHERE project_id = ? AND chapter_idx < ? ORDER BY chapter_idx DESC LIMIT ?`,
    )
    .all(projectId, chapterIdx, MAX_LOOKBACK) as unknown as {
    chapter_idx: number;
    state_json: string;
    text_hash: string;
  }[];
  if (rows.length === 0) return null;

  // 正文被改过的章，状态卡已过期，不能当权威事实
  const hashes = new Map<number, string>();
  for (const r of rows) {
    const content = chapterContent(projectId, r.chapter_idx, db);
    if (content) hashes.set(r.chapter_idx, hashText(content));
  }

  const valid: { chapter: number; state: ChapterState }[] = [];
  for (const r of rows) {
    const h = hashes.get(r.chapter_idx);
    if (!h || h !== r.text_hash) continue;
    try {
      valid.push({ chapter: r.chapter_idx, state: JSON.parse(r.state_json) as ChapterState });
    } catch {
      /* ignore */
    }
  }
  if (valid.length === 0) return null;
  valid.sort((a, b) => a.chapter - b.chapter);

  const numbers = new Map<string, { value: number; chapter: number }>();
  const items = new Map<string, { name: string; status: string; holder?: string; chapter: number }>();
  let rank: string | undefined;
  let location: string | undefined;
  let timeLeft: { what: string; at: string }[] = [];
  let threads: string[] = [];
  for (const { chapter, state } of valid) {
    for (const n of state.numbers ?? []) numbers.set(n.metric, { value: n.value, chapter });
    for (const it of state.items ?? []) items.set(it.name, { name: it.name, status: it.status, holder: it.holder, chapter });
    if (state.rank) rank = state.rank;
    if (state.location) location = state.location;
    if ((state.timeLeft ?? []).length) timeLeft = state.timeLeft;
    if ((state.threads ?? []).length) threads = state.threads;
  }

  return {
    throughChapter: valid[valid.length - 1].chapter,
    numbers: [...numbers].map(([metric, v]) => ({ metric, ...v })),
    items: [...items.values()],
    rank,
    location,
    timeLeft,
    threads,
  };
}

const ITEM_LABEL: Record<string, string> = { held: "持有", lost: "遗失", used: "已消耗", destroyed: "已损毁", unknown: "状态不明" };

/** 渲染成注入用的状态块，硬限制 800 字；超长优先删悬念、再删早期数值 */
export function renderStateBlock(projectId: string, chapterIdx: number, db: Db = ensureMigrated()): string {
  const s = getStateBefore(projectId, chapterIdx, db);
  if (!s) return "";
  const head = `（以第 ${s.throughChapter} 章末为准）`;
  const lines: string[] = [head];
  if (s.numbers.length) lines.push(`数值：${s.numbers.map((n) => `${n.metric} ${n.value}`).join("；")}`);
  if (s.rank) lines.push(`阶位：${s.rank}`);
  if (s.location) lines.push(`位置：${s.location}`);
  const held = s.items.filter((i) => i.status === "held");
  const gone = s.items.filter((i) => i.status !== "held");
  if (held.length) lines.push(`持有：${held.map((i) => (i.holder ? `${i.name}（${i.holder}）` : i.name)).join("、")}`);
  if (gone.length) lines.push(`已变动：${gone.map((i) => `${i.name}（${ITEM_LABEL[i.status] ?? i.status}）`).join("、")}`);
  if (s.timeLeft.length) lines.push(`限时：${s.timeLeft.map((t) => `${t.what} ${t.at}`).join("；")}`);
  const text = lines.join("\n");
  if (text.length <= MAX_BLOCK) {
    if (s.threads.length) {
      const withThreads = `${text}\n未解悬念：${s.threads.join("；")}`;
      if (withThreads.length <= MAX_BLOCK) return withThreads;
    }
    return text;
  }
  // 超长：先砍悬念，再按数值从后往前（较晚章节优先保留）
  return lines.slice(0, 6).join("\n").slice(0, MAX_BLOCK);
}

/** 全书状态卡重建：逐章抽取，可断点续跑（已有且 hash 一致直接跳过） */
export async function rebuildStates(
  projectId: string,
  ctx: { setProgress: (p: JobProgress) => void; signal: AbortSignal },
  db: Db = ensureMigrated(),
  opts: { from?: number; to?: number; force?: boolean } = {},
): Promise<{ extracted: number; skipped: number; failed: number }> {
  const from = Math.max(1, Math.floor(Number(opts.from ?? 1)));
  const rows = db
    .prepare(
      `SELECT chapter_idx, word_count FROM chapter
        WHERE project_id = ? AND chapter_idx >= ? AND word_count > 300
        ORDER BY chapter_idx ASC`,
    )
    .all(projectId, from) as unknown as { chapter_idx: number; word_count: number }[];
  const to = Math.min(Math.floor(Number(opts.to ?? Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  const list = rows.filter((r) => r.chapter_idx <= to);

  let extracted = 0;
  let skipped = 0;
  let failed = 0;
  for (let i = 0; i < list.length; i++) {
    if (ctx.signal.aborted) break;
    const idx = list[i].chapter_idx;
    ctx.setProgress({
      message: `抽取第 ${idx} 章状态（${i + 1}/${list.length}）…`,
      done: i,
      total: list.length,
      current: idx,
    });
    try {
      const before = db
        .prepare(`SELECT text_hash FROM chapter_state WHERE project_id = ? AND chapter_idx = ?`)
        .get(projectId, idx) as unknown as { text_hash: string } | undefined;
      const content = chapterContent(projectId, idx, db);
      if (!content) {
        skipped += 1;
        continue;
      }
      const same = before?.text_hash === hashText(content);
      const st = await extractChapterState(projectId, idx, db, { signal: ctx.signal, force: opts.force || !same });
      if (st) {
        if (same && !opts.force) skipped += 1;
        else extracted += 1;
      } else {
        skipped += 1;
      }
    } catch (e) {
      if (ctx.signal.aborted) break;
      failed += 1;
      ctx.setProgress({
        message: `第 ${idx} 章状态抽取失败：${(e as Error).message.slice(0, 60)}（继续下一章）`,
        done: i + 1,
        total: list.length,
      });
    }
  }
  ctx.setProgress({
    message: `状态卡重建完成：新抽 ${extracted} 章，跳过 ${skipped}，失败 ${failed}`,
    done: list.length,
    total: list.length,
  });
  return { extracted, skipped, failed };
}
