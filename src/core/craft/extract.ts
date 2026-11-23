import { z } from "zod";
import { callJson } from "../llm/callJson.ts";
import { requireLlm } from "../config/store.ts";
import type { Db } from "../db/driver.ts";
import { now } from "../util/id.ts";
import {
  CRAFT_KINDS,
  CRAFT_KIND_LABELS,
  CRAFT_STAGES,
  createCraftDoc,
  listCraftDocs,
  type CraftDoc,
  type CraftKind,
} from "./store.ts";

/**
 * 从一段文本（范文、章节、笔记、拆书稿）里抽取可复用的写作知识条目。
 *
 * 与项目级词条抽取的区别：这里抽的是「怎么写」的知识（技法、结构、桥段、模板、片段），
 * 不抽某本书的人名地名；产出进全局知识库，之后所有项目都能检索到。
 */

export interface CraftExtractContext {
  setProgress: (p: { message: string; done?: number; total?: number; current?: number }) => void;
  signal: AbortSignal;
}

const CraftExtractItem = z.object({
  kind: z.enum(CRAFT_KINDS),
  title: z.string().min(2).max(60),
  summary: z.string().max(300).default(""),
  body: z.string().max(1200).default(""),
  tags: z.array(z.string().max(16)).max(8).default([]),
  stage: z.string().max(20).default("any"),
  channel: z.enum(["男频", "女频", ""]).default(""),
  genre: z.string().max(20).default(""),
  importance: z.number().int().min(1).max(5).default(3),
});

const CraftExtractSchema = z.object({
  items: z.array(CraftExtractItem).max(12).default([]),
});

const SYSTEM = [
  "你是网文编辑兼拆书作者。任务：把给定文本提炼成「可复用的写作知识条目」，供之后写别的书时检索参考。",
  "",
  "只提炼文本里真实体现出来的写法，不要编造；不要抽这本书的具体人名、地名、门派名本身。",
  "条目类型 kind：",
  "- methodology 方法论：可迁移的写法（如何开篇、如何写钩子、如何控节奏、如何写对话）；",
  "- case 拆书案例：这段文本做对了/做错了什么，用「结构 + 为什么有效」讲清楚；",
  "- fragment 素材片段：可复用的感官细节、动作描写、场景氛围、对白句式（只留结构和关键句，不整段抄）；",
  "- asset 设定资产：可套用的人设模板、势力模板、金手指模板、世界观规则模板；",
  "- template 题材模板：题材套路、爽点、禁忌。",
  "",
  "硬性要求：",
  "1. title 必须是一个结论或模板名（6–24 字），不要用「第 3 章分析」这种文件名式标题。",
  "2. summary 一句话写清「这条知识解决什么问题」，不超过 100 字。",
  "3. body 写可执行的做法：步骤/条件/反例/为什么有效；不超过 600 字；不要 markdown 代码块。",
  "4. stage 填最适合注入的阶段：brief 立项 / overview 总览 / outline 全书大纲 / volume 卷纲 / opening 开篇 / chapter.outline 章纲 / chapter 正文 / any 通用。",
  "5. importance：5 = 改稿时优先照着做的核心规律；4 = 重要；3 = 常规；1–2 = 备用。",
  "6. 最多 8 条；宁可少而准，不要把同一件事拆成多条。",
  "",
  "输出 JSON：{\"items\":[{kind,title,summary,body,tags,stage,channel,genre,importance}]}，不要解释、不要 markdown。",
].join("\n");

function normalizeStage(stage: string): string {
  const s = stage.trim();
  if (!s) return "any";
  return (CRAFT_STAGES as readonly string[]).includes(s) ? s : "any";
}

export interface CraftExtractResult {
  created: number;
  skipped: number;
  batches: number;
  failed: number;
  docs: CraftDoc[];
}

/** 文本 → 知识条目（不落库之外的副作用；调用方负责后台任务进度） */
export async function extractCraftFromText(
  db: Db,
  ctx: CraftExtractContext,
  opts: { text: string; title?: string; sourceRef?: string },
): Promise<CraftExtractResult> {
  const text = String(opts.text ?? "").trim();
  if (text.length < 40) throw new Error("抽取内容太短（至少 40 字）");
  const cfg = requireLlm(db);
  const CHUNK = 12000;
  const chunks: string[] = [];
  for (let i = 0; i < text.length && chunks.length < 3; i += CHUNK) {
    chunks.push(text.slice(i, i + CHUNK));
  }

  const result: CraftExtractResult = { created: 0, skipped: 0, batches: 0, failed: 0, docs: [] };
  const existingTitles = new Set(listCraftDocs(db, { limit: 500 }).docs.map((d) => `${d.kind}:${d.title}`));

  for (let i = 0; i < chunks.length; i++) {
    if (ctx.signal.aborted) break;
    ctx.setProgress({
      message: `拆解第 ${i + 1}/${chunks.length} 段`,
      done: i,
      total: chunks.length,
      current: i + 1,
    });
    let parsed: z.infer<typeof CraftExtractSchema> | null = null;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          system: SYSTEM,
          user: [
            opts.title ? `来源标题：${opts.title}` : "",
            `文本（第 ${i + 1} 段，共 ${chunks.length} 段）：`,
            chunks[i],
            "",
            "请提炼最多 8 条可复用写作知识。",
          ]
            .filter(Boolean)
            .join("\n"),
          schema: CraftExtractSchema,
          stage: "craft.extract",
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
          console.error("[craft.extract] 失败", err);
        }
      }
    }
    if (!parsed) continue;
    result.batches++;

    for (const item of parsed.items) {
      const title = item.title.trim();
      if (!title) {
        result.skipped++;
        continue;
      }
      const key = `${item.kind}:${title}`;
      if (existingTitles.has(key)) {
        result.skipped++;
        continue;
      }
      const kind = (CRAFT_KINDS as readonly string[]).includes(item.kind) ? (item.kind as CraftKind) : "methodology";
      try {
        const { doc } = createCraftDoc(db, {
          kind,
          title,
          summary: item.summary,
          body: item.body,
          tags: item.tags,
          channel: item.channel,
          genre: item.genre,
          stage: normalizeStage(item.stage),
          source: "extract",
          sourceRef: opts.sourceRef ? `${opts.sourceRef}#${result.batches}:${title}` : "",
          importance: item.importance,
        });
        existingTitles.add(key);
        result.docs.push(doc);
        result.created++;
      } catch {
        result.skipped++;
      }
    }
  }

  ctx.setProgress({
    message: `拆解完成：新增 ${result.created} 条`,
    done: chunks.length,
    total: chunks.length,
    current: chunks.length,
  });
  return result;
}

export const CRAFT_EXTRACT_STAGE = "craft.extract";
export function craftExtractStartedAt(): number {
  return now();
}
export function craftKindLabel(kind: string): string {
  return CRAFT_KIND_LABELS[kind as CraftKind] ?? kind;
}
