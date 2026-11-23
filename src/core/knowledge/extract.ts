import { z } from "zod";
import { callJson } from "../llm/callJson.ts";
import { requireLlm } from "../config/store.ts";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import {
  KB_KINDS,
  KB_RELATION_KINDS,
  addRelation,
  createEntry,
  findEntryByTerm,
  scanMentions,
  updateEntry,
  type KbEntry,
} from "./knowledge.ts";

/**
 * 从已写正文里「抽取」知识库词条。
 *
 * 只做抽取，不改正文；每批正文调一次模型，产出结构化词条 + 关系。
 * 合并策略：同名/同别名视为同一条，只补空字段、合并别名、取更高重要度与更早首次出现；
 * 冲突时保留人工已写内容（不覆盖非空 summary/detail）。
 */

export interface ExtractContext {
  setProgress: (p: { message: string; done?: number; total?: number; current?: number }) => void;
  signal: AbortSignal;
}

const ExtractEntry = z.object({
  kind: z.enum(KB_KINDS),
  name: z.string().min(1).max(40),
  aliases: z.array(z.string().max(40)).max(6).default([]),
  summary: z.string().max(300).default(""),
  detail: z.string().max(1500).default(""),
  tags: z.array(z.string().max(20)).max(6).default([]),
  importance: z.number().int().min(1).max(5).default(3),
  chapter: z.number().int().min(1),
});

const ExtractRelation = z.object({
  from: z.string().min(1).max(40),
  to: z.string().min(1).max(40),
  kind: z.enum(KB_RELATION_KINDS),
  note: z.string().max(100).default(""),
});

const ExtractSchema = z.object({
  entries: z.array(ExtractEntry).max(60).default([]),
  relations: z.array(ExtractRelation).max(40).default([]),
});

const SYSTEM = [
  "你是长篇小说的资料编辑。任务：从给定正文里抽取「知识库词条」，让作者之后写新章节时能查得到。",
  "",
  "只抽正文里**明确出现**的人物、地点、势力、物品、力量体系、术语、事件、规则。",
  "硬性要求：",
  "1. name 必须使用正文里的原词（人名用全名；地名/势力名/物品名/术语名原样照抄）；没有名字的路人不要抽。",
  "2. summary 一句话写清「是什么/对剧情有什么用」，不要复述情节，不要写“本章中……”；不超过 120 字。",
  "3. detail 只写正文已经确认的细节：身份、能力、限制、代价、归属、位置、已知规则；没有就留空字符串。",
  "4. aliases 只收正文里真实出现过的别称/简称；同一个人不要拆成多条。",
  "5. kind 取值：character 人物 / location 地点 / faction 势力 / item 物品 / power 力量体系 / term 术语 / event 事件 / rule 规则（世界规则、禁忌、代价）/ other。",
  "6. importance：5 = 主角/核心金手指/贯穿全书的规则；4 = 重要配角、关键地点/物品；3 = 常规设定；2 = 一次性道具；1 = 背景。",
  "7. relations 只写正文已明确的关系：ally 盟友 / rival 敌对 / family 亲属 / belongs 属于 / owns 拥有 / located 位于 / causes 导致 / knows 知晓 / other。from/to 必须填 entries 里的 name。",
  "8. 每批最多 40 条；宁可少抽，也不要编造正文里没有的设定。",
  "",
  "输出 JSON：{\"entries\":[{kind,name,aliases,summary,detail,tags,importance,chapter}],\"relations\":[{from,to,kind,note}]}",
  "chapter 填该词条第一次出现的章节号。不要输出 markdown 代码块，不要解释。",
].join("\n");

function chunkText(rows: { chapter_idx: number; title: string | null; content: string }[]): string {
  return rows
    .map((r) => `第${r.chapter_idx}章${r.title ? `《${r.title}》` : ""}\n${r.content.slice(0, 7000)}`)
    .join("\n\n=====\n\n");
}

function appearsIn(text: string, term: string): boolean {
  const t = term.trim();
  return t.length > 0 && text.includes(t);
}

interface MergeResult {
  created: number;
  updated: number;
  skipped: number;
  relations: number;
  entries: KbEntry[];
}

function mergeOne(
  projectId: string,
  e: z.infer<typeof ExtractEntry>,
  text: string,
  db: Db,
  out: MergeResult,
): void {
  const name = e.name.trim();
  const aliases = e.aliases.map((a) => a.trim()).filter(Boolean);
  if (!name) return;
  if (!appearsIn(text, name) && !aliases.some((a) => appearsIn(text, a))) {
    out.skipped++;
    return;
  }
  const matches = findEntryByTerm(projectId, name, db).filter((m) => m.kind === e.kind);
  const byAlias = matches.length ? matches : aliases.flatMap((a) => findEntryByTerm(projectId, a, db)).filter((m) => m.kind === e.kind);
  const existing = byAlias[0];
  if (existing) {
    if (existing.locked) {
      out.skipped++;
      return;
    }
    const mergedAliases = [...new Set([...existing.aliases, ...aliases].filter((a) => a && a !== name))].slice(0, 20);
    const patch: Parameters<typeof updateEntry>[2] = {
      aliases: mergedAliases,
      importance: Math.max(existing.importance, e.importance),
    };
    if (!existing.summary && e.summary) patch.summary = e.summary;
    if (!existing.detail && e.detail) patch.detail = e.detail;
    if (e.chapter && (existing.firstChapter == null || e.chapter < existing.firstChapter)) {
      patch.firstChapter = e.chapter;
    }
    updateEntry(projectId, existing.id, patch, db);
    out.updated++;
    return;
  }
  try {
    const r = createEntry(
      projectId,
      {
        kind: e.kind,
        name,
        aliases,
        summary: e.summary,
        detail: e.detail,
        tags: e.tags,
        importance: e.importance,
        firstChapter: e.chapter,
        // 模型抽出来的词条先进草稿，确认后才当设定用（避免抽错的名字直接进正文约束）
        status: "draft",
        source: "chapter",
      },
      db,
    );
    out.created++;
    out.entries.push(r.entry);
  } catch {
    out.skipped++;
  }
}

export interface ExtractResult {
  chapters: number;
  batches: number;
  created: number;
  updated: number;
  skipped: number;
  relations: number;
  failed: number;
}

/**
 * 从正文抽取知识库。chapters 为空时抽全部已写章节（每批 3 章）。
 * 已有人工词条不会被覆盖；重复执行是幂等的（同名合并）。
 */
export async function extractKnowledge(
  projectId: string,
  ctx: ExtractContext,
  db: Db = ensureMigrated(),
  opts: { chapters?: number[]; maxChapters?: number } = {},
): Promise<ExtractResult> {
  const wanted = opts.chapters?.length ? new Set(opts.chapters) : null;
  const all = db
    .prepare(
      `SELECT chapter_idx, title, content FROM chapter
        WHERE project_id = ? AND word_count > 300 ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as { chapter_idx: number; title: string | null; content: string }[];
  let rows = wanted ? all.filter((r) => wanted.has(r.chapter_idx)) : all;
  if (opts.maxChapters && rows.length > opts.maxChapters) rows = rows.slice(-opts.maxChapters);
  if (!rows.length) {
    ctx.setProgress({ message: "还没有可抽取的正文（正文需超过 300 字）", done: 1, total: 1 });
    return { chapters: 0, batches: 0, created: 0, updated: 0, skipped: 0, relations: 0, failed: 0 };
  }

  const cfg = requireLlm(db);
  const batchSize = 3;
  const batches: (typeof rows)[] = [];
  for (let i = 0; i < rows.length; i += batchSize) batches.push(rows.slice(i, i + batchSize));

  const total: ExtractResult = {
    chapters: rows.length,
    batches: batches.length,
    created: 0,
    updated: 0,
    skipped: 0,
    relations: 0,
    failed: 0,
  };

  for (let bi = 0; bi < batches.length; bi++) {
    if (ctx.signal.aborted) throw new Error("已停止");
    const batch = batches[bi];
    const first = batch[0].chapter_idx;
    const last = batch[batch.length - 1].chapter_idx;
    ctx.setProgress({
      message: `正在从第 ${first}–${last} 章抽取知识库…`,
      done: bi,
      total: batches.length,
      current: last,
    });

    const user = [
      `项目已确认的既有词条（不要重复造，名字一致就沿用）：`,
      db
        .prepare(`SELECT name, kind FROM kb_entry WHERE project_id = ? ORDER BY importance DESC LIMIT 60`)
        .all(projectId)
        .map((r) => `- [${(r as { kind: string }).kind}] ${(r as { name: string }).name}`)
        .join("\n") || "（暂无）",
      "",
      "以下是正文：",
      chunkText(batch),
      "",
      "请输出 JSON。",
    ].join("\n");

    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          schema: ExtractSchema,
          stage: `knowledge.extract.${first}-${last}`,
          system: SYSTEM,
          user,
          maxTokens: 5000,
          temperature: 0.1,
          timeoutMs: 240_000,
          repairs: attempt === 0 ? 1 : 0,
          signal: ctx.signal,
          onUsage: (u) => {
            db.prepare(
              `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
               VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
            ).run(
              ulid(),
              projectId,
              `knowledge.extract.${first}-${last}`,
              u.model,
              u.promptTokens,
              u.completionTokens,
              u.latencyMs,
              now(),
            );
          },
        });

        const text = chunkText(batch);
        const merged: MergeResult = { created: 0, updated: 0, skipped: 0, relations: 0, entries: [] };
        for (const e of value.entries) mergeOne(projectId, e, text, db, merged);
        for (const r of value.relations) {
          const from = findEntryByTerm(projectId, r.from, db)[0];
          const to = findEntryByTerm(projectId, r.to, db)[0];
          if (!from || !to || from.id === to.id) continue;
          try {
            addRelation(projectId, { fromId: from.id, toId: to.id, kind: r.kind, note: r.note }, db);
            merged.relations++;
          } catch {
            /* 单条关系失败不影响整批 */
          }
        }
        total.created += merged.created;
        total.updated += merged.updated;
        total.skipped += merged.skipped;
        total.relations += merged.relations;
        ok = true;
      } catch (e) {
        if (attempt === 1) {
          total.failed++;
          console.warn(`[knowledge] 第 ${first}–${last} 章抽取失败：`, (e as Error).message);
        }
      }
    }
    ctx.setProgress({ message: `已抽取第 ${first}–${last} 章`, done: bi + 1, total: batches.length, current: last });
  }

  // 抽完顺手扫一遍章节引用，让「出现章节」有数据
  ctx.setProgress({ message: "正在统计词条在正文中的出现位置…", done: batches.length, total: batches.length });
  try {
    scanMentions(projectId, db);
  } catch {
    /* 扫描失败不影响抽取结果 */
  }
  return total;
}

/** 供 UI 显示的抽取预览（不落库）：抽取第 N 章前 3 个批次会太慢，这里只做单批 */
export async function previewKnowledgeExtraction(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: { chapters?: number[] } = {},
): Promise<{ entries: z.infer<typeof ExtractEntry>[] }> {
  const cfg = requireLlm(db);
  return previewWithCfg(projectId, cfg, db, opts);
}

async function previewWithCfg(
  projectId: string,
  cfg: ReturnType<typeof requireLlm>,
  db: Db,
  opts: { chapters?: number[] },
): Promise<{ entries: z.infer<typeof ExtractEntry>[] }> {
  const wanted = opts.chapters?.length ? new Set(opts.chapters) : null;
  const all = db
    .prepare(`SELECT chapter_idx, title, content FROM chapter WHERE project_id = ? AND word_count > 300 ORDER BY chapter_idx`)
    .all(projectId) as unknown as { chapter_idx: number; title: string | null; content: string }[];
  const rows = (wanted ? all.filter((r) => wanted.has(r.chapter_idx)) : all).slice(0, 3);
  if (!rows.length) return { entries: [] };
  const text = chunkText(rows);
  const { value } = await callJson({
    cfg,
    schema: ExtractSchema,
    stage: `knowledge.preview.${rows[0].chapter_idx}-${rows[rows.length - 1].chapter_idx}`,
    system: SYSTEM,
    user: `以下是正文：\n${text}\n\n请输出 JSON。`,
    maxTokens: 4000,
    temperature: 0.1,
    timeoutMs: 180_000,
  });
  return { entries: value.entries.filter((e) => appearsIn(text, e.name)) };
}
