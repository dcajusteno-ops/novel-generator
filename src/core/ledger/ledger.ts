import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { now, ulid } from "../util/id.ts";
import { countCjk } from "../quality/metrics.ts";
import { pruneItemsAtChapter } from "../state/itemHistory.ts";
import type { JobProgress } from "../jobs/runner.ts";

export const LEDGER_METRICS = [
  "积分",
  "寿命",
  "融合度",
  "清醒度",
  "意识稳定性",
  "完整度",
  "污染率",
  "修正值",
  "倒计时",
] as const;

export type LedgerMetric = (typeof LEDGER_METRICS)[number];

export function isLedgerMetric(value: string): value is LedgerMetric {
  return (LEDGER_METRICS as readonly string[]).includes(value);
}

/** 可以按“收入/支出”累加的指标；其余是状态值，只做展示 */
export function isAdditiveMetric(metric: string): boolean {
  return metric === "积分" || metric === "寿命";
}

export type LedgerKind = "balance" | "transition" | "gain" | "spend" | "state";

export interface LedgerRow {
  chapter: number;
  metric: string;
  kind: LedgerKind;
  value: number;
  value2?: number;
  expected?: number;
  expected2?: number;
  diff?: number;
  valueText: string;
  value2Text?: string;
  quote: string;
  pos: number;
  status: "ok" | "mismatch" | "income" | "expense" | "state" | "unbaselined";
  note?: string;
  /** 与台账余额不一致、且前面没有抽到任何收支：多半是漏抽，不应据此改写正文 */
  missed?: boolean;
}

export interface LedgerView {
  metric: LedgerMetric;
  additive: boolean;
  rows: LedgerRow[];
  stats: {
    events: number;
    chapters: number;
    extractedChapters: number;
    totalChapters: number;
    mismatches: number;
    staleChapters: number[];
    missingChapters: number[];
  };
  extractedAt: number | null;
}

interface LedgerEventRow {
  id: string;
  chapter_idx: number;
  metric: string;
  kind: LedgerKind;
  value: number;
  value2: number | null;
  value_text: string;
  value2_text: string | null;
  quote: string;
  pos: number;
  text_hash: string;
  created_at: number;
}

const eventSchema = z.object({
  metric: z.enum(LEDGER_METRICS),
  kind: z.enum(["balance", "transition", "gain", "spend", "state"]),
  value: z.number(),
  value2: z.number().optional(),
  value_text: z.string().min(1).max(30),
  value2_text: z.string().min(1).max(30).optional(),
  quote: z.string().min(2).max(220),
});

const extractSchema = z.object({
  chapters: z
    .array(
      z.object({
        chapter: z.number().int().min(1),
        events: z.array(eventSchema).max(40),
      }),
    )
    .max(6),
});

const SYSTEM_EXTRACT = [
  "你是小说数值台账的抽取器。只抽取正文中明确写出的数值事实，不做推断、不补全、不评价。",
  "【指标】积分、寿命、融合度、清醒度、意识稳定性、完整度、污染率、修正值、倒计时。",
  "【事件类型】",
  "- balance：明确写“当前还剩多少”（当前积分/余额/总积分/寿命余量）。",
  "- transition：同一句写 A → B、从 A 降到 B、A 掉到 B。",
  "- gain：明确写获得/奖励/结算/入账/返还 +N。",
  "- spend：明确写扣除/花费/消耗/支付/透支 -N。",
  "- state：融合度/清醒度/意识稳定性/完整度/污染率/修正值/倒计时等状态值。",
  "【只抽已经发生的】",
  "1. 价格、报价、建议道具、可兑换列表、确认框里的“需消耗/价格/扣除X/小时”都不算发生。",
  "2. 只有正文紧接着写“确认/已扣除/扣除成功/已消耗/余额变为/积分跌至/当前余额/剩余积分”才算实际收支。",
  "3. “扣除当前总积分的20%”“积分归零”“积分结算85%”不是固定金额，不要当 gain/spend。",
  "4. “预计/预期/可获/收益”是预测，不算已发生。",
  "【硬规则】",
  "5. quote 必须逐字复制正文中包含数字的短句，不得改写；正文里找不到原句就不要输出。",
  "6. value_text / value2_text 必须是 quote 里原样的数字文本（含逗号），value 用数字。",
  "7. 不要把花费/获得的数字当成 balance。",
  "8. 同一句已经用 A→B 表示变化时，不要再额外输出 spend/gain，避免重复计算。",
  "9. 同一句有多个独立数字时拆成多条，每条 quote 只围绕一个事实；A→B 例外。",
  "10. 倒计时 value 统一用秒；寿命 value 用小时；百分比 value 只填数字。",
  "11. 只输出 JSON。",
  '【输出格式】{"chapters":[{"chapter":1,"events":[{"metric":"积分","kind":"balance","value":1200,"value_text":"1200","quote":"【当前积分余额：1200。】"}]}]}',
  "没有可抽取的数值就输出 {\"chapters\":[]}。",
].join("\n");

function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** 抽取规则改了就升版本，旧缓存自动失效 */
const EXTRACT_VERSION = "v1";

function contentHash(content: string): string {
  return hashText(`${EXTRACT_VERSION}\n${content}`);
}

const NUM_RE = /-?\d[\d,，]*(?:\.\d+)?/g;

function parseNum(text: string): number {
  return Number(text.replace(/[,，]/g, ""));
}

function approx(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.01;
}

function tokensOf(text: string): { text: string; value: number; index: number }[] {
  const out: { text: string; value: number; index: number }[] = [];
  NUM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUM_RE.exec(text))) {
    const value = parseNum(m[0]);
    if (Number.isFinite(value)) out.push({ text: m[0], value, index: m.index });
  }
  return out;
}

function numberTextFor(quote: string, value: number, preferred?: string): string | null {
  const tokens = tokensOf(quote);
  if (preferred) {
    const prefToken = preferred.match(NUM_RE)?.[0];
    if (prefToken && approx(parseNum(prefToken), value)) {
      const hit = tokens.find((t) => t.text === prefToken);
      if (hit) return hit.text;
    }
  }
  return tokens.find((t) => approx(t.value, value))?.text ?? null;
}

function formatLike(token: string, value: number): string {
  const hasComma = token.includes(",") || token.includes("，");
  if (hasComma) {
    return Number.isInteger(value)
      ? value.toLocaleString("en-US")
      : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  if (token.includes(".")) return String(value);
  return String(Math.round(value));
}

function replaceToken(
  quote: string,
  oldToken: string,
  newValue: number,
  from = 0,
): { quote: string; next: number } | null {
  // 必须按完整数字 token 匹配，避免把 "200" 替换进 "14200" 里面
  const hit = tokensOf(quote).find((t) => t.text === oldToken && t.index >= from);
  if (!hit) return null;
  const replacement = formatLike(oldToken, newValue);
  return {
    quote: quote.slice(0, hit.index) + replacement + quote.slice(hit.index + hit.text.length),
    next: hit.index + replacement.length,
  };
}

function looksNonExecuted(quote: string): boolean {
  const priceLike =
    /(价格|售价|需消耗|需要消耗|建议道具|可兑换|确认开启？|确认扣除？|\/小时|每小时|预计|预期|收益|可获|扣除当前总积分的\s*\d+%|扣除总积分的\s*\d+%)/.test(
      quote,
    );
  const executed =
    /(已扣除|扣除成功|已消耗|已花费|当前余额|当前积分|剩余积分|余额\s*[:：]|跌至|降至|变为|结算\s*[:：]|结算后)/.test(
      quote,
    );
  return priceLike && !executed;
}

function baseRow(e: LedgerEventRow): LedgerRow {
  return {
    chapter: e.chapter_idx,
    metric: e.metric,
    kind: e.kind,
    value: e.value,
    value2: e.value2 ?? undefined,
    valueText: e.value_text,
    value2Text: e.value2_text ?? undefined,
    quote: e.quote,
    pos: e.pos,
    status: "ok",
  };
}

function buildRows(events: LedgerEventRow[]): LedgerRow[] {
  const sorted = [...events].sort((a, b) => a.chapter_idx - b.chapter_idx || a.pos - b.pos);
  // 百分比/倒计时等状态值不做收支累加，只按时间线展示
  const additive = sorted.length > 0 && isAdditiveMetric(sorted[0].metric);
  if (!additive) {
    return sorted.map((e) => ({ ...baseRow(e), status: "state" as const }));
  }

  const rows: LedgerRow[] = [];
  let run: number | null = null;
  let movements = 0;

  for (const e of sorted) {
    const base = baseRow(e);

    if (e.kind === "state") {
      rows.push({ ...base, status: "state" });
      continue;
    }

    if (e.kind === "balance") {
      const expected: number = run === null ? e.value : run;
      const diff = e.value - expected;
      const missed = run !== null && !approx(e.value, expected) && movements === 0;
      rows.push({
        ...base,
        expected,
        diff,
        missed,
        status: run === null || approx(e.value, expected) ? "ok" : "mismatch",
        note:
          run === null
            ? "起始余额"
            : approx(e.value, expected)
              ? undefined
              : missed
                ? "中间未抽到收支，可能漏记"
                : "与台账余额不一致",
      });
      // 平衡句是正文里写明的余额，用它重设基线；否则一次漏抽会让后面所有章节越算越偏
      run = e.value;
      movements = 0;
      continue;
    }

    if (e.kind === "transition") {
      if (e.value2 === null) continue;
      const delta = e.value2 - e.value;
      const expected: number = run === null ? e.value : run;
      const expected2: number = expected + delta;
      const ok = run === null || (approx(e.value, expected) && approx(e.value2, expected2));
      const missed = run !== null && !ok && movements === 0;
      rows.push({
        ...base,
        expected,
        expected2,
        diff: e.value2 - expected2,
        missed,
        status: ok ? "ok" : "mismatch",
        note:
          run === null
            ? "起始余额"
            : ok
              ? undefined
              : missed
                ? "中间未抽到收支，可能漏记"
                : "与台账余额不一致",
      });
      // 同 balance：以正文写明的结束值重设基线
      run = e.value2;
      movements = 0;
      continue;
    }

    if (e.kind === "gain" || e.kind === "spend") {
      if (run === null) {
        rows.push({ ...base, status: "unbaselined", note: "前面还没有余额基线" });
        continue;
      }
      run += e.kind === "gain" ? e.value : -e.value;
      rows.push({
        ...base,
        expected: run,
        status: e.kind === "gain" ? "income" : "expense",
        note: run < 0 ? "台账余额为负，可能漏记收入" : undefined,
      });
      movements++;
    }
  }

  return rows;
}

export function getLedger(
  projectId: string,
  metric: string,
  db: Db = ensureMigrated(),
): LedgerView {
  const picked: LedgerMetric = isLedgerMetric(metric) ? metric : "积分";
  const chapters = db
    .prepare(
      `SELECT chapter_idx, content FROM chapter
        WHERE project_id = ? AND word_count > 300 ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as { chapter_idx: number; content: string }[];
  const hashByChapter = new Map(chapters.map((c) => [c.chapter_idx, contentHash(c.content)]));

  const cacheRows = db
    .prepare(
      `SELECT chapter_idx, text_hash, extracted_at FROM ledger_extract_cache WHERE project_id = ?`,
    )
    .all(projectId) as unknown as {
    chapter_idx: number;
    text_hash: string;
    extracted_at: number;
  }[];
  const cache = new Map(cacheRows.map((r) => [r.chapter_idx, r.text_hash]));
  const extractedChapters = chapters.filter(
    (c) => cache.get(c.chapter_idx) === hashByChapter.get(c.chapter_idx),
  ).length;

  const events = db
    .prepare(
      `SELECT * FROM ledger_event WHERE project_id = ? AND metric = ?
        ORDER BY chapter_idx, pos`,
    )
    .all(projectId, picked) as unknown as LedgerEventRow[];

  const stale = new Set<number>();
  const fresh: LedgerEventRow[] = [];
  for (const e of events) {
    const currentHash = hashByChapter.get(e.chapter_idx);
    if (!currentHash || currentHash !== e.text_hash) {
      stale.add(e.chapter_idx);
    } else {
      fresh.push(e);
    }
  }

  const touched = new Set(fresh.map((e) => e.chapter_idx));
  const missing = chapters
    .filter(
      (c) =>
        cache.get(c.chapter_idx) !== hashByChapter.get(c.chapter_idx) &&
        !stale.has(c.chapter_idx),
    )
    .map((c) => c.chapter_idx);
  const rows = buildRows(fresh);
  const mismatch = rows.filter((r) => r.status === "mismatch").length;
  const extractedAt = cacheRows.length
    ? Math.max(...cacheRows.map((r) => r.extracted_at))
    : null;

  return {
    metric: picked,
    additive: isAdditiveMetric(picked),
    rows,
    stats: {
      events: fresh.length,
      chapters: touched.size,
      extractedChapters,
      totalChapters: chapters.length,
      mismatches: mismatch,
      staleChapters: [...stale].sort((a, b) => a - b),
      missingChapters: missing,
    },
    extractedAt,
  };
}

export interface LedgerExtractContext {
  setProgress: (p: JobProgress) => void;
  signal: AbortSignal;
}

function validEvent(
  e: z.infer<typeof eventSchema>,
  content: string,
): {
  value: number;
  value2?: number;
  valueText: string;
  value2Text?: string;
  pos: number;
} | null {
  if (!content.includes(e.quote)) return null;

  // A→B / 从 A 降到 B 必须按 transition 处理，不能当余额
  if (e.kind === "balance" && /(→|->|降至|降到|跌至|从.{0,12}(降到|到))/.test(e.quote)) {
    return null;
  }

  // 价格/报价/确认框/预测/百分比扣罚不是实际收支
  if (e.kind === "gain" || e.kind === "spend") {
    if (looksNonExecuted(e.quote)) return null;
    const token = tokensOf(e.quote).find((t) => approx(t.value, e.value));
    if (token && /^\s*%/.test(e.quote.slice(token.index + token.text.length))) return null;
  }

  if (e.kind === "transition") {
    if (e.value2 === undefined) return null;
    const target2 = e.value2;
    const tokens = tokensOf(e.quote);
    const a = tokens.findIndex((t) => approx(t.value, e.value));
    const b = tokens.findIndex((t, i) => i !== a && approx(t.value, target2));
    if (a < 0 || b < 0) return null;
    // 以原句里的先后顺序为准，避免模型把 A→B 写成 B→A
    const first = a < b ? tokens[a] : tokens[b];
    const second = a < b ? tokens[b] : tokens[a];
    return {
      value: first.value,
      value2: second.value,
      valueText: first.text,
      value2Text: second.text,
      pos: content.indexOf(e.quote),
    };
  }

  const valueText = numberTextFor(e.quote, e.value, e.value_text);
  if (!valueText) return null;
  return { value: e.value, valueText, pos: content.indexOf(e.quote) };
}

/**
 * 抽取数值台账：按章缓存，正文没变就跳过。
 * 写 ledger_event，不改正文。
 */
export async function extractLedger(
  projectId: string,
  ctx: LedgerExtractContext,
  db: Db = ensureMigrated(),
  opts: { chapters?: number[] } = {},
): Promise<{ events: number; chapters: number; failed: number }> {
  const wanted = opts.chapters?.length ? new Set(opts.chapters) : null;
  const allRows = db
    .prepare(
      `SELECT chapter_idx, title, content FROM chapter
        WHERE project_id = ? AND word_count > 300 ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as { chapter_idx: number; title: string; content: string }[];
  const rows = wanted ? allRows.filter((r) => wanted.has(r.chapter_idx)) : allRows;

  const cacheRows = db
    .prepare(`SELECT chapter_idx, text_hash FROM ledger_extract_cache WHERE project_id = ?`)
    .all(projectId) as unknown as { chapter_idx: number; text_hash: string }[];
  const cached = new Map(cacheRows.map((r) => [r.chapter_idx, r.text_hash]));

  const targets = rows.filter((r) => cached.get(r.chapter_idx) !== contentHash(r.content));
  if (!targets.length) {
    ctx.setProgress({ message: "台账已经是最新，无需重新抽取", done: 1, total: 1 });
    return { events: 0, chapters: 0, failed: 0 };
  }

  const cfg = requireLlm(db);
  const chunkSize = 4;
  const chunks: (typeof targets)[] = [];
  for (let i = 0; i < targets.length; i += chunkSize) chunks.push(targets.slice(i, i + chunkSize));

  let events = 0;
  let chaptersDone = 0;
  let failed = 0;

  for (let ci = 0; ci < chunks.length; ci++) {
    if (ctx.signal.aborted) throw new Error("已停止");
    const chunk = chunks[ci];
    ctx.setProgress({
      message: `正在抽取第 ${chunk[0].chapter_idx}–${chunk[chunk.length - 1].chapter_idx} 章的数值…`,
      done: ci,
      total: chunks.length,
      current: chunk[chunk.length - 1].chapter_idx,
    });

    const user = chunk
      .map(
        (c) =>
          `第${c.chapter_idx}章${c.title ? `《${c.title}》` : ""}\n${c.content.slice(0, 8000)}`,
      )
      .join("\n\n========\n\n");

    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          schema: extractSchema,
          stage: `ledger.extract.${chunk[0].chapter_idx}-${chunk[chunk.length - 1].chapter_idx}`,
          maxTokens: 4500,
          temperature: 0.1,
          timeoutMs: 240_000,
          repairs: attempt === 0 ? 1 : 0,
          signal: ctx.signal,
          system: SYSTEM_EXTRACT,
          user,
          onUsage: (u) => {
            db.prepare(
              `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
               VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
            ).run(
              ulid(),
              projectId,
              `ledger.extract.${chunk[0].chapter_idx}-${chunk[chunk.length - 1].chapter_idx}`,
              u.model,
              u.promptTokens,
              u.completionTokens,
              u.latencyMs,
              now(),
            );
          },
        });

        const byChapter = new Map(chunk.map((c) => [c.chapter_idx, c]));
        for (const ch of value.chapters) {
          const source = byChapter.get(ch.chapter);
          if (!source) continue;
          const textHash = contentHash(source.content);
          const seen = new Set<string>();
          const insert = db.prepare(
            `INSERT INTO ledger_event
               (id, project_id, chapter_idx, metric, kind, value, value2, value_text, value2_text, quote, pos, text_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          db.exec("BEGIN");
          try {
            db.prepare(
              `DELETE FROM ledger_event WHERE project_id = ? AND chapter_idx = ?`,
            ).run(projectId, ch.chapter);
            for (const e of ch.events) {
              const valid = validEvent(e, source.content);
              if (!valid) continue;
              const key = `${e.metric}|${e.kind}|${valid.value}|${valid.value2 ?? ""}|${valid.pos}|${valid.valueText}`;
              if (seen.has(key)) continue;
              seen.add(key);
              insert.run(
                ulid(),
                projectId,
                ch.chapter,
                e.metric,
                e.kind,
                valid.value,
                valid.value2 ?? null,
                valid.valueText,
                valid.value2Text ?? null,
                e.quote,
                valid.pos,
                textHash,
                now(),
              );
              events++;
            }
            // 即使本章没有任何数值事件，也记为“已抽过”，避免每次重抽
            db.prepare(
              `INSERT INTO ledger_extract_cache (project_id, chapter_idx, text_hash, extracted_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(project_id, chapter_idx) DO UPDATE SET
                 text_hash = excluded.text_hash,
                 extracted_at = excluded.extracted_at`,
            ).run(projectId, ch.chapter, textHash, now());
            db.exec("COMMIT");
            chaptersDone++;
          } catch (e) {
            db.exec("ROLLBACK");
            throw e;
          }
        }
        done = true;
      } catch (e) {
        if (ctx.signal.aborted) throw new Error("已停止");
      }
    }
    if (!done) failed++;
  }

  ctx.setProgress({
    message: `台账抽取完成：${chaptersDone} 章 / ${events} 条${failed ? `（${failed} 个批次失败）` : ""}`,
    done: chunks.length,
    total: chunks.length,
  });
  return { events, chapters: chaptersDone, failed };
}

export interface ApplyLedgerResult {
  changed: number[];
  edits: number;
  skipped: number;
}

/**
 * 按台账修正：只替换对不上的余额数字，不重写整章、不调用模型。
 */
export function applyLedgerFixes(
  projectId: string,
  metric: string,
  chapters: number[] | undefined,
  db: Db = ensureMigrated(),
): ApplyLedgerResult {
  const view = getLedger(projectId, metric, db);
  if (!view.additive) {
    throw new Error(`${view.metric} 是状态值，不能按收支台账自动修正`);
  }
  const picked = chapters?.length ? new Set(chapters) : null;
  const fixes = view.rows.filter(
    (r) => r.status === "mismatch" && (!picked || picked.has(r.chapter)),
  );
  if (!fixes.length) return { changed: [], edits: 0, skipped: 0 };

  const byChapter = new Map<number, LedgerRow[]>();
  for (const f of fixes) byChapter.set(f.chapter, [...(byChapter.get(f.chapter) ?? []), f]);

  const changed: number[] = [];
  let edits = 0;
  let skipped = 0;

  // 整批一个事务：中途失败不留下半套修正
  tx(db, () => {
  for (const [chapterIdx, rows] of byChapter) {
    const row = db
      .prepare(`SELECT id, content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapterIdx) as unknown as { id: string; content: string } | undefined;
    if (!row?.content) {
      skipped += rows.length;
      continue;
    }

    let content = row.content;
    const sorted = [...rows].sort((a, b) => b.pos - a.pos);
    for (const f of sorted) {
      const expected = f.expected;
      if (expected === undefined) {
        skipped++;
        continue;
      }
      // 台账余额是推断值：前面漏抽收支时它会越算越偏，负数余额绝不能写进正文
      if (f.missed || expected < 0 || (f.expected2 !== undefined && f.expected2 < 0)) {
        skipped++;
        continue;
      }
      // 同一句原文出现多次时无法判断改哪一处，宁可跳过让人工确认
      if (content.split(f.quote).length - 1 !== 1) {
        skipped++;
        continue;
      }
      const pos = content.indexOf(f.quote);
      let next = replaceToken(f.quote, f.valueText, expected);
      if (!next) {
        skipped++;
        continue;
      }
      let quote = next.quote;
      if (f.kind === "transition" && f.value2Text && f.expected2 !== undefined) {
        next = replaceToken(quote, f.value2Text, f.expected2, next.next);
        if (!next) {
          skipped++;
          continue;
        }
        quote = next.quote;
      }
      content = content.slice(0, pos) + quote + content.slice(pos + f.quote.length);
      edits++;
    }

    if (content === row.content) continue;

    const cjk = countCjk(content);
    const version =
      ((db
        .prepare(`SELECT max(version) AS v FROM chapter_version WHERE chapter_id = ?`)
        .get(row.id) as unknown as { v: number | null })?.v ?? 0) + 1;
    const t = now();
    db.prepare(
      `UPDATE chapter SET content = ?, word_count = ?, status = 'needs_review',
              current_version = ?, updated_at = ? WHERE id = ?`,
    ).run(content, cjk, version, t, row.id);
    db.prepare(
      `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
    ).run(ulid(), row.id, version, content, cjk, `数值台账修正：${view.metric}`, t);
    // 正文改了，该章台账与状态卡都过期：删掉缓存，下次显示 missing 而不是旧数据
    db.prepare(`DELETE FROM ledger_event WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
    db.prepare(`DELETE FROM ledger_extract_cache WHERE project_id = ? AND chapter_idx = ?`).run(
      projectId,
      chapterIdx,
    );
    db.prepare(`DELETE FROM chapter_state WHERE project_id = ? AND chapter_idx = ?`).run(projectId, chapterIdx);
    pruneItemsAtChapter(projectId, chapterIdx, db);
    changed.push(chapterIdx);
  }
  });

  return { changed: changed.sort((a, b) => a - b), edits, skipped };
}
