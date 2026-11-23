import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { now, ulid } from "../util/id.ts";
import {
  createCraftDoc,
  listCraftDocs,
  updateCraftDoc,
  CRAFT_STAGES,
  type CraftDoc,
  type CraftKind,
} from "./store.ts";

/**
 * 拆书：把「别人的书」变成可迁移的写作知识。
 *
 * 三条硬约束（这是本模块与「导入范文」最大的区别）：
 * 1. 不落原文：整本书只在内存里过一遍，进库的只有「方法 + 证据位置（第几章/什么场景）」。
 * 2. 不抄句子：提示词明确禁止粘贴原文，只允许描述位置与机制；摘录超过 10 字视为违规。
 * 3. 可回溯：每条都带 evidence（章节 + 场景 + 为什么有效），将来能回原书核对。
 *
 * 任务进度写进 craft_job 表（全局，不绑项目），页面按 jobId 轮询。
 */

export const DECONSTRUCT_MAX_CHARS = 240_000;
// 必须 ≥ ceil(DECONSTRUCT_MAX_CHARS / 默认块字数)：24 块只能覆盖 216k，剩下 24k 会被静默丢掉
export const DECONSTRUCT_MAX_BLOCKS = 28;

/** 把公开网页转成纯文本：去脚本样式、块级标签转换行、解常见实体。 */
export function stripHtmlToText(html: string): string {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/(?:p|div|br|h[1-6]|li|tr|section|article|blockquote)>/gi, "\n")
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/[ \t\u3000]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const BLOCK_CHARS = 9_000;

const DIMENSIONS = [
  "叙事架构",
  "世界观设定",
  "剧情引擎",
  "人物系统",
  "情绪工程",
  "伏笔反转",
  "文笔叙事",
  "主题内核",
  "商业适配",
  "创新差异化",
] as const;

export interface CraftJobProgress {
  message: string;
  done?: number;
  total?: number;
  current?: number;
}

export type CraftJobStatus = "running" | "done" | "failed" | "cancelled";

export interface CraftJob {
  id: string;
  kind: string;
  title: string;
  status: CraftJobStatus;
  progress: CraftJobProgress | null;
  result: unknown;
  error: string;
  createdAt: number;
  updatedAt: number;
}

interface CraftJobRow {
  id: string;
  kind: string;
  title: string;
  status: string;
  progress_json: string | null;
  result_json: string | null;
  error_json: string | null;
  created_at: number;
  updated_at: number;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToJob(row: CraftJobRow): CraftJob {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    status: row.status as CraftJobStatus,
    progress: parseJson<CraftJobProgress | null>(row.progress_json, null),
    result: parseJson<unknown>(row.result_json, null),
    error: parseJson<string>(row.error_json, ""),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function craftJobDb(db?: Db): Db {
  return db ?? ensureMigrated();
}

export function getCraftJob(db: Db, id: string): CraftJob | null {
  const row = db.prepare(`SELECT * FROM craft_job WHERE id = ?`).get(id) as unknown as CraftJobRow | undefined;
  return row ? rowToJob(row) : null;
}

export function listCraftJobs(db: Db, limit = 12): CraftJob[] {
  const rows = db
    .prepare(`SELECT * FROM craft_job ORDER BY created_at DESC LIMIT ?`)
    .all(Math.max(1, Math.min(50, limit))) as unknown as CraftJobRow[];
  return rows.map(rowToJob);
}

export function createCraftJob(db: Db, title: string): string {
  const id = ulid();
  const t = now();
  db.prepare(
    `INSERT INTO craft_job (id, kind, title, status, progress_json, result_json, error_json, created_at, updated_at)
     VALUES (?, 'deconstruct', ?, 'running', ?, NULL, NULL, ?, ?)`,
  ).run(
    id,
    title.slice(0, 120),
    JSON.stringify({ message: "准备中…", done: 0, total: 0 } satisfies CraftJobProgress),
    t,
    t,
  );
  return id;
}

function patchJob(
  db: Db,
  id: string,
  patch: { status?: CraftJobStatus; progress?: CraftJobProgress; result?: unknown; error?: string },
): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.status) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (patch.progress) {
    sets.push("progress_json = ?");
    params.push(JSON.stringify(patch.progress));
  }
  if (patch.result !== undefined) {
    sets.push("result_json = ?");
    params.push(JSON.stringify(patch.result));
  }
  if (patch.error !== undefined) {
    sets.push("error_json = ?");
    params.push(JSON.stringify(patch.error));
  }
  if (!sets.length) return;
  sets.push("updated_at = ?");
  params.push(now(), id);
  db.prepare(`UPDATE craft_job SET ${sets.join(", ")} WHERE id = ?`).run(...params);
}

const cancelKey = (id: string) => `craft_job_cancel:${id}`;

export function requestCraftJobCancel(db: Db, id: string): boolean {
  const job = getCraftJob(db, id);
  if (!job || job.status !== "running") return false;
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(cancelKey(id), JSON.stringify(true), now());
  return true;
}

function cancelRequested(db: Db, id: string): boolean {
  return Boolean(db.prepare(`SELECT 1 AS x FROM app_config WHERE key = ?`).get(cancelKey(id)));
}

/** 章节切分：先按「第 N 章 / Chapter N / 1. 标题」这类行切，再合并成约 9000 字的分析块 */
export function splitIntoBlocks(
  raw: string,
  opts: { blockChars?: number; maxBlocks?: number } = {},
): { label: string; text: string; chars: number }[] {
  const blockChars = Math.max(2_000, opts.blockChars ?? BLOCK_CHARS);
  const maxBlocks = Math.max(1, opts.maxBlocks ?? DECONSTRUCT_MAX_BLOCKS);
  const text = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\u3000]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text) return [];

  const headingRe =
    /^[ \t\u3000]*(?:第[〇零一二三四五六七八九十百千万两0-9]{1,8}[章节回卷][^\n]{0,30}|Chapter\s+\d{1,4}[^\n]{0,40}|[0-9]{1,4}[、.．][^\n]{0,30})$/gm;
  const marks: { index: number; label: string }[] = [];
  for (const m of text.matchAll(headingRe)) {
    const label = m[0].trim().slice(0, 40);
    if (label) marks.push({ index: m.index ?? 0, label });
    if (marks.length >= 3_000) break;
  }

  const segments: { label: string; text: string }[] = [];
  if (marks.length >= 2) {
    if (marks[0].index > 0) {
      const head = text.slice(0, marks[0].index).trim();
      if (head.length > 200) segments.push({ label: "开篇", text: head });
    }
    for (let i = 0; i < marks.length; i++) {
      const start = marks[i].index;
      const end = i + 1 < marks.length ? marks[i + 1].index : text.length;
      const body = text.slice(start, end).trim();
      if (body) segments.push({ label: marks[i].label, text: body });
    }
  } else {
    segments.push({ label: "全文", text });
  }

  const blocks: { label: string; text: string; chars: number }[] = [];
  let buf = "";
  let bufLabel = "";
  const flush = () => {
    const body = buf.trim();
    if (body) blocks.push({ label: bufLabel || "全文", text: body, chars: body.length });
    buf = "";
    bufLabel = "";
  };
  for (const seg of segments) {
    if (seg.text.length > blockChars * 1.5) {
      flush();
      for (let i = 0; i < seg.text.length && blocks.length < maxBlocks; i += blockChars) {
        const piece = seg.text.slice(i, i + blockChars).trim();
        if (piece) blocks.push({ label: `${seg.label}（续${Math.floor(i / blockChars) + 1}）`, text: piece, chars: piece.length });
      }
      continue;
    }
    if (buf && buf.length + seg.text.length > blockChars) flush();
    if (!bufLabel) bufLabel = seg.label;
    buf += (buf ? "\n\n" : "") + seg.text;
  }
  flush();
  return blocks.slice(0, maxBlocks);
}

function normalizeStage(stage: string): string {
  const s = String(stage ?? "").trim();
  if (!s) return "any";
  return (CRAFT_STAGES as readonly string[]).includes(s) ? s : "any";
}

function cjkCount(text: string): number {
  return (text.match(/[\u4e00-\u9fa5]/g) ?? []).length;
}

const ItemSchema = z.object({
  kind: z.enum(["case", "methodology"]).default("case"),
  title: z.string().min(4).max(40),
  summary: z.string().max(200).default(""),
  evidence: z.string().max(160).default(""),
  technique: z.string().max(600).default(""),
  effect: z.string().max(300).default(""),
  transfer: z.string().max(300).default(""),
  stage: z.string().max(20).default("any"),
  dimensions: z.array(z.string().max(10)).max(4).default([]),
  importance: z.number().int().min(1).max(5).default(3),
});

const BlockSchema = z.object({
  items: z.array(ItemSchema).max(6).default([]),
});

const OverviewSchema = z.object({
  headline: z.string().max(80).default(""),
  narrative: z.string().max(400).default(""),
  world: z.string().max(400).default(""),
  engine: z.string().max(400).default(""),
  characters: z.string().max(400).default(""),
  emotion: z.string().max(300).default(""),
  foreshadow: z.string().max(300).default(""),
  prose: z.string().max(300).default(""),
  theme: z.string().max(300).default(""),
  commercial: z.string().max(300).default(""),
  innovation: z.string().max(300).default(""),
  transferable: z.array(z.string().max(60)).max(10).default([]),
});

const SYSTEM = [
  "你是资深网文编辑，正在做「拆书」：把一本参考书拆成可迁移的写作知识，供作者写自己的书时使用。",
  "",
  "最重要的一条：**不抄原文**。",
  "- 不允许输出原文句子、原文段落、对白原句；不要用引号引用正文。",
  "- 需要指向证据时，只写位置与场景：「第 7 章 · 主角第一次被门派当众羞辱」这种描述。",
  "- 书中的人名、地名可以提，但只用于说明位置，不要把它们变成知识条目本身。",
  "",
  "每条知识必须包含四件事：",
  "1. evidence 证据位置：第几章/什么场景，让人能回去核对；",
  "2. technique 具体做法：可执行的步骤，动词开头，写清「先做什么、再做什么」；",
  "3. effect 为什么有效：读者心理层面的解释，不要空话；",
  "4. transfer 怎么迁移：换成自己的书、自己的题材该怎么用，带一句反例（写砸会怎样）。",
  "",
  "kind：case = 这本书里具体桥段为什么成立；methodology = 跨书可用的写法规律。",
  "title 是结论式短句（6–20 字），例如「用代价递增代替直接变强」「章末停在未答的问话上」。",
  "dimensions 从这些里选 1–3 个：叙事架构 / 世界观设定 / 剧情引擎 / 人物系统 / 情绪工程 / 伏笔反转 / 文笔叙事 / 主题内核 / 商业适配 / 创新差异化。",
  "stage 填最适合注入的阶段：brief / outline / volume / chapter.outline / chapter / any。",
  "importance：5 = 这本书最核心的可迁移手法；3 = 有参考价值；1–2 = 细枝末节。",
  "",
  "每个块最多 6 条，宁可少而准；同一件事不要拆成多条。只输出 JSON：{\"items\":[...]}，不要解释、不要 markdown。",
].join("\n");

const OVERVIEW_SYSTEM = [
  "你是资深网文编辑。现在拿到的不是原文，而是一本书拆解出来的若干条方法（标题 + 机制），",
  "请据此写一份「全书拆书总览」，供作者写自己的书时参考。不要编造原文细节，不要复述具体章节情节。",
  "",
  "十个维度各写 1–3 句：叙事架构 / 世界观设定 / 剧情引擎 / 人物系统 / 情绪工程 / 伏笔反转 / 文笔叙事 / 主题内核 / 商业适配 / 创新差异化。",
  "另给 transferable：3–8 条「这本书最值得抄走的手法」，每条是一句可执行的话。",
  "只输出 JSON，不要 markdown。",
].join("\n");

export interface DeconstructOptions {
  title: string;
  text: string;
  channel?: string;
  genre?: string;
  sourceLabel?: string;
  blockChars?: number;
  maxBlocks?: number;
}

export interface DeconstructResult {
  jobId: string;
  title: string;
  blocks: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  entries: { id: string; kind: string; title: string }[];
}

export interface DeconstructContext {
  setProgress: (p: CraftJobProgress) => void;
  signal: AbortSignal;
}

function bodyOf(item: z.infer<typeof ItemSchema>): string {
  const parts = [
    item.evidence ? `证据位置：${item.evidence}` : "",
    item.technique ? `做法：${item.technique}` : "",
    item.effect ? `为什么有效：${item.effect}` : "",
    item.transfer ? `怎么迁移：${item.transfer}` : "",
  ].filter(Boolean);
  return parts.join("\n");
}

/** 把一条拆书结果写进库：同名条目已存在则更新（锁定条目跳过），返回动作 */
function upsertDeconstructed(
  db: Db,
  input: {
    kind: CraftKind;
    title: string;
    summary: string;
    body: string;
    tags: string[];
    stage: string;
    channel: string;
    genre: string;
    importance: number;
    sourceRef: string;
  },
  index: Map<string, CraftDoc>,
): { doc: CraftDoc; action: "created" | "updated" | "skipped" } {
  const key = `${input.kind}:${input.title}`;
  const existing = index.get(key);
  if (existing) {
    if (existing.locked) return { doc: existing, action: "skipped" };
    const tags = Array.from(new Set([...existing.tags, ...input.tags])).slice(0, 12);
    const doc = updateCraftDoc(db, existing.id, {
      summary: input.summary || existing.summary,
      body: input.body || existing.body,
      tags,
      stage: input.stage !== "any" ? input.stage : existing.stage,
      importance: Math.max(existing.importance, input.importance),
    });
    index.set(key, doc);
    return { doc, action: "updated" };
  }
  const created = createCraftDoc(db, {
    kind: input.kind,
    title: input.title,
    summary: input.summary,
    body: input.body,
    tags: input.tags,
    stage: input.stage,
    channel: input.channel,
    genre: input.genre,
    source: "extract",
    sourceRef: input.sourceRef,
    importance: input.importance,
  });
  index.set(key, created.doc);
  return { doc: created.doc, action: "created" };
}

/** 真正跑拆书：调用方负责建 job 行与收尾（startDeconstruct 已封装） */
export async function runDeconstruct(
  db: Db,
  jobId: string,
  opts: DeconstructOptions,
  ctx: DeconstructContext,
): Promise<DeconstructResult> {
  const cfg = requireLlm(db);
  const title = String(opts.title ?? "").trim() || "未命名参考书";
  const channel = ["男频", "女频"].includes(String(opts.channel ?? "")) ? String(opts.channel) : "";
  const genre = String(opts.genre ?? "").trim().slice(0, 20);
  const blocks = splitIntoBlocks(opts.text, { blockChars: opts.blockChars, maxBlocks: opts.maxBlocks });
  if (!blocks.length) throw new Error("没有可分析的正文");

  const index = new Map<string, CraftDoc>();
  for (const doc of listCraftDocs(db, { limit: 2000 }).docs) index.set(`${doc.kind}:${doc.title}`, doc);

  const result: DeconstructResult = {
    jobId,
    title,
    blocks: blocks.length,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    entries: [],
  };
  const collected: string[] = [];

  for (let i = 0; i < blocks.length; i++) {
    if (ctx.signal.aborted) break;
    ctx.setProgress({
      message: `拆解「${blocks[i].label}」（${i + 1}/${blocks.length}）`,
      done: i,
      total: blocks.length,
      current: i + 1,
    });

    let parsed: z.infer<typeof BlockSchema> | null = null;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          system: SYSTEM,
          user: [
            `参考书：《${title}》${channel ? ` · ${channel}` : ""}${genre ? ` · ${genre}` : ""}`,
            opts.sourceLabel ? `来源：${opts.sourceLabel}` : "",
            `本块位置：${blocks[i].label}（第 ${i + 1}/${blocks.length} 块）`,
            "",
            blocks[i].text,
            "",
            "请按系统要求输出最多 6 条可迁移的写作知识（JSON）。",
          ]
            .filter(Boolean)
            .join("\n"),
          schema: BlockSchema,
          stage: "craft.deconstruct",
          maxTokens: 4000,
          temperature: 0.4,
          repairs: attempt === 0 ? 2 : 0,
          signal: ctx.signal,
        });
        parsed = value;
      } catch (err) {
        if (ctx.signal.aborted) break;
        if (attempt === 1) {
          result.failed++;
          console.error("[craft.deconstruct] 分块拆解失败", err);
        }
      }
    }
    if (!parsed) continue;

    for (const item of parsed.items) {
      const itemTitle = item.title.trim();
      if (itemTitle.length < 4) {
        result.skipped++;
        continue;
      }
      const body = bodyOf(item);
      if (cjkCount(body) < 20) {
        // 没写做法/证据的条目没有迁移价值，丢掉
        result.skipped++;
        continue;
      }
      const summary = (item.summary || item.technique).replace(/\s+/g, " ").trim().slice(0, 200);
      const tags = Array.from(new Set([title, ...item.dimensions])).slice(0, 8);
      const out = upsertDeconstructed(
        db,
        {
          kind: item.kind === "methodology" ? "methodology" : "case",
          title: itemTitle,
          summary,
          body,
          tags,
          stage: normalizeStage(item.stage),
          channel,
          genre,
          importance: item.importance,
          sourceRef: `deconstruct:${jobId}:${i}:${itemTitle}`,
        },
        index,
      );
      if (out.action === "created") result.created++;
      else if (out.action === "updated") result.updated++;
      else result.skipped++;
      if (out.action !== "skipped") {
        result.entries.push({ id: out.doc.id, kind: out.doc.kind, title: out.doc.title });
        collected.push(`${out.doc.title}｜${summary}`);
      }
    }
  }

  // 收尾：用「方法 + 机制」写一份全书总览（不再喂原文）
  if (!ctx.signal.aborted && collected.length) {
    ctx.setProgress({
      message: "写全书拆书总览…",
      done: blocks.length,
      total: blocks.length,
      current: blocks.length,
    });
    try {
      const { value } = await callJson({
        cfg,
        system: OVERVIEW_SYSTEM,
        user: [
          `参考书：《${title}》${channel ? ` · ${channel}` : ""}${genre ? ` · ${genre}` : ""}`,
          "",
          "这本书拆出来的方法（标题｜机制）：",
          collected.slice(0, 60).join("\n"),
          "",
          "请输出 JSON 总览。",
        ].join("\n"),
        schema: OverviewSchema,
        stage: "craft.deconstruct",
        maxTokens: 3000,
        temperature: 0.4,
        repairs: 1,
        signal: ctx.signal,
      });
      const dims: [string, string][] = [
        ["叙事架构", value.narrative],
        ["世界观设定", value.world],
        ["剧情引擎", value.engine],
        ["人物系统", value.characters],
        ["情绪工程", value.emotion],
        ["伏笔反转", value.foreshadow],
        ["文笔叙事", value.prose],
        ["主题内核", value.theme],
        ["商业适配", value.commercial],
        ["创新差异化", value.innovation],
      ];
      const body = [
        ...dims.filter(([, t]) => t.trim()).map(([k, t]) => `${k}：${t.trim()}`),
        value.transferable.length ? `\n最值得抄走的手法：\n${value.transferable.map((t) => `- ${t}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      const overviewTitle = `拆书 ·《${title}》`;
      const out = upsertDeconstructed(
        db,
        {
          kind: "case",
          title: overviewTitle,
          summary: (value.headline || value.narrative || `${title} 的全书拆解`).slice(0, 200),
          body,
          tags: Array.from(new Set(["拆书总览", title, ...DIMENSIONS.slice(0, 3)])).slice(0, 8),
          stage: "any",
          channel,
          genre,
          importance: 4,
          sourceRef: `deconstruct:${jobId}:overview`,
        },
        index,
      );
      if (out.action === "created") result.created++;
      else if (out.action === "updated") result.updated++;
      result.entries.push({ id: out.doc.id, kind: out.doc.kind, title: out.doc.title });
    } catch (err) {
      if (!ctx.signal.aborted) console.error("[craft.deconstruct] 总览失败", err);
    }
  }

  return result;
}

/** 起点入口：建 job 行 → 后台跑（不阻塞请求）→ 写进度与结果 */
export function startDeconstruct(db: Db, opts: DeconstructOptions): string {
  const text = String(opts.text ?? "");
  if (cjkCount(text) < 500) throw new Error("正文太短（至少 500 个汉字）");
  if (text.length > DECONSTRUCT_MAX_CHARS) {
    throw new Error(`一次最多 ${DECONSTRUCT_MAX_CHARS} 字，请分批拆（或用「从链接导入」按篇拆）`);
  }
  const jobId = createCraftJob(db, String(opts.title ?? "").trim() || "未命名参考书");
  const controller = new AbortController();
  const started = now();

  void (async () => {
    try {
      const result = await runDeconstruct(db, jobId, opts, {
        setProgress: (p) => patchJob(db, jobId, { progress: p }),
        signal: controller.signal,
      });
      const cancelled = cancelRequested(db, jobId);
      patchJob(db, jobId, {
        status: cancelled ? "cancelled" : "done",
        progress: {
          message: cancelled
            ? `已取消：已入库 ${result.created + result.updated} 条`
            : `完成：新增 ${result.created} 条、更新 ${result.updated} 条、跳过 ${result.skipped} 条`,
          done: result.blocks,
          total: result.blocks,
          current: result.blocks,
        },
        result,
      });
      db.prepare(`DELETE FROM app_config WHERE key = ?`).run(cancelKey(jobId));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      patchJob(db, jobId, {
        status: cancelRequested(db, jobId) ? "cancelled" : "failed",
        error: message,
        progress: { message: `失败：${message}` },
      });
    } finally {
      if (now() - started < 0) console.error("[craft.deconstruct] 时钟异常");
    }
  })();

  return jobId;
}

export { DIMENSIONS as DECONSTRUCT_DIMENSIONS, BLOCK_CHARS as DECONSTRUCT_BLOCK_CHARS };
