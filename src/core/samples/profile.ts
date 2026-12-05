import { z } from "zod";
import type { ParsedSample } from "./parse.ts";

/**
 * 样板书画像：从一本用户认可的样板书里提炼出的「可复用的写法」。
 *
 * 设计原则：
 * - 学角度与骨架，不学原文：画像里不存正文，只有结构化的写法描述；
 * - 体量小：整块注入提示词也只有 400–700 字，可以每章都带；
 * - 全部字段有兜底：LLM 少写一两个字段不至于让整次提炼失败。
 */
export const styleProfileSchema = z.object({
  /** 切入角度：这本书「从谁的眼睛看、站在谁的立场」 */
  angle: z.string().min(4).max(80).catch("（未提炼）"),
  /** 一句话卖点 / 读者点进来的理由 */
  hook: z.string().max(60).catch(""),
  /** 叙事视角与人称 */
  pov: z.string().max(40).catch("第三人称限知"),
  /** 语言风格：句子长短、口语度、吐槽密度 */
  tone: z.string().max(100).catch(""),
  /** 开篇法：第一章怎么起手 */
  opening: z.string().max(120).catch(""),
  pacing: z
    .object({
      chapterChars: z.number().int().min(500).max(6000).catch(2200),
      arcChaptersMin: z.number().int().min(3).max(200).catch(25),
      arcChaptersMax: z.number().int().min(5).max(300).catch(60),
      payoffEveryChapters: z.number().int().min(1).max(6).catch(2),
    })
    .catch({ chapterChars: 2200, arcChaptersMin: 25, arcChaptersMax: 60, payoffEveryChapters: 2 }),
  /** 副本/卷的命名法（快穿题材的关键钩子） */
  arcTitleStyle: z.string().max(100).catch(""),
  /** 章节标题的写法规则，2–5 条 */
  chapterTitleRules: z.array(z.string().min(2).max(50)).max(5).catch([]),
  /** 章节标题样例（不超过 12 条） */
  titleExamples: z.array(z.string().min(1).max(20)).max(12).catch([]),
  /** 这本书反复用的爽点/桥段 */
  tropes: z.array(z.string().min(1).max(30)).max(10).catch([]),
  /** 不要碰的东西：照抄原文、特定雷点 */
  taboos: z.array(z.string().min(1).max(40)).max(6).catch([]),
});

export type StyleProfile = z.infer<typeof styleProfileSchema>;

/** 模型没配 / 提炼失败时的确定性兜底画像：只用解析出的结构，不编内容 */
export function fallbackProfile(p: ParsedSample): StyleProfile {
  const arcChars = p.arcs.filter((a) => a.chapters >= 3).map((a) => a.chapters);
  const min = arcChars.length ? Math.min(...arcChars) : 25;
  const max = arcChars.length ? Math.max(...arcChars) : 60;
  const chapterChars = p.chapterCount > 0 ? Math.round(p.charCount / p.chapterCount) : 2200;
  return {
    angle: "以配角/女配视角切入，把被动挨打的工具人写成主动搅局的主角（学样书的站位，不抄剧情）",
    hook: p.intro ? p.intro.split(/[。！？\n]/u)[0]!.slice(0, 40) : "",
    pov: "第三人称限知，贴着主角写",
    tone: "短句、口语、带点吐槽和小爽点，不端着",
    opening: "第一章就撞进冲突里：原主正被拿捏，主角睁眼即接管身体并立刻破局",
    pacing: {
      chapterChars,
      arcChaptersMin: min,
      arcChaptersMax: max,
      payoffEveryChapters: 2,
    },
    arcTitleStyle: "副本名 = 世界类型 + 身份反差（如「萌宝文里的恶毒女配」「朕的摄政王殿下」）",
    chapterTitleRules: [
      "标题 6–14 字，要能一眼看出这一章发生了什么事",
      "用短句或对话，不带书名号、不写标点结尾",
      "快穿副本内可用「副本名+序号」，副本最后一章用「副本名·终」",
    ],
    titleExamples: p.titles.slice(0, 12),
    tropes: ["原主被欺压 → 主角当场反打", "系统吐槽当笑点", "身份反转揭穿", "打脸前任/白莲"],
    taboos: ["不得照抄样书的剧情、人名、副本与桥段", "不得整段复写样书句子"],
  };
}

/** 给提示词用的画像文本：≤ 700 字，先角度后技法 */
export function renderStyleProfile(profile: StyleProfile, sampleTitle?: string | null): string {
  const t = profile;
  const nums = `每章约 ${t.pacing.chapterChars} 字，一个副本 ${t.pacing.arcChaptersMin}–${t.pacing.arcChaptersMax} 章，每 ${t.pacing.payoffEveryChapters} 章至少一个爽点`;
  const rules = t.chapterTitleRules.length ? t.chapterTitleRules.map((r, i) => `  ${i + 1}) ${r}`).join("\n") : "";
  const examples = t.titleExamples.length ? t.titleExamples.slice(0, 10).map((x) => `「${x}」`).join(" ") : "";
  return [
    `【参考样书画像${sampleTitle ? ` · ${sampleTitle}` : ""}】`,
    "下面是一本读者认可的同类书的写法画像。只学角度、节奏与标题法，不要复刻它的剧情、人名、副本和句子。",
    `- 切入角度：${t.angle}`,
    t.hook ? `- 一句话卖点：${t.hook}` : "",
    `- 视角：${t.pov}`,
    t.tone ? `- 语言：${t.tone}` : "",
    t.opening ? `- 开篇法：${t.opening}` : "",
    `- 节奏：${nums}`,
    t.arcTitleStyle ? `- 副本命名：${t.arcTitleStyle}` : "",
    rules ? `- 章节标题规则：\n${rules}` : "",
    examples ? `- 标题样例（模仿这个「通俗度」，不要照抄）：${examples}` : "",
    t.tropes.length ? `- 常用爽点：${t.tropes.join("、")}` : "",
    t.taboos.length ? `- 禁止：${t.taboos.join("；")}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1400);
}

/** 给章纲提示词的「标题命名」短规则 */
export function titleRuleText(profile: StyleProfile): string {
  const ex = profile.titleExamples.slice(0, 6).map((x) => `「${x}」`).join(" ");
  const rules = profile.chapterTitleRules.map((r, i) => `${i + 1}) ${r}`);
  return [
    "章节标题必须通俗易懂，让读者扫一眼就知道这章讲什么：",
    "宁短勿长：优先 4–10 字，短句或对话，不用书名号、不在结尾加标点；",
    ...(rules.length
      ? ["参考样书的标题写法：", ...rules]
      : ["可以带情绪、反差或身份揭示（如「她认出了我是谁」「今天谁也别想带走她」）；"]),
    profile.arcTitleStyle ? `副本命名参考：${profile.arcTitleStyle}` : "",
    ex ? `样书标题的通俗度参考：${ex}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
