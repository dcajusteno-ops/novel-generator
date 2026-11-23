import type { BriefData } from "../db/repos/brief.ts";
import type { Recipe } from "../recipes/builtin.ts";
import { policyOf } from "../skills/merge.ts";
import { renderStageSkills } from "../skills/loader.ts";
import { getCategoryDefinition } from "../recipes/categories.ts";
import type { BlockKey } from "./schemas.ts";
import { BLOCK_LABELS } from "./schemas.ts";

const BLOCK_SHAPE: Record<BlockKey, string> = {
  title: `{"candidates":[{"text":"6-14字，前4字能看出题材，不用生僻字","why":"为什么这个名字能点进来"}]}  // 5 个候选`,
  blurb: `{"candidates":[{"text":"三段共100-150字：处境 / 转折 / 钩子。禁止讲世界观、讲境界、写诗"}]}  // 3 个候选`,
  selling_point: `{"oneLine":"一句话卖点","targetReader":"谁最爱看，越具体越好","differentiator":"和同类最大的不同"}`,
  logline: `{"text":"谁+处境+变故+要做什么，60字内"}`,
  main_arc: `{"acts":[{"name":"第一幕名","goal":"主角此阶段目标","turn":"阶段末发生了什么不可逆的转折"}],"ending":"结局是什么，解决了什么","stakes":"输了会失去什么"}`,
  world: `{"oneLine":"这个世界和现实最大的不同","rules":[{"rule":"规则名","constraint":"对主角的具体限制","consequence":"违反会怎样"}],"geography":"主要地点，100字内","history":"关键历史，100字内","taboos":["不能出现的能力或设定"]}  // rules 至少 3 条，每条必须可判定`,
  power_system: `{"resource":"力量/资源叫什么，从哪来","levels":[{"name":"阶位名","desc":"这一阶能做什么"}],"ceiling":"天花板在哪，为什么主角不能一下到顶"}  // levels 至少 5 阶，名字要短`,
  factions: `{"items":[{"name":"势力名","stance":"对主角什么态度","goal":"它自己要什么","firstAppearEstimate":12}]}`,
  protagonist: `{"name":"姓名","identity":"身份","want":"现在最想要什么（具体到眼前）","flaw":"缺陷，必须能让他真的吃亏","bottomLine":"宁死不做的事","arc":["起点状态","中点变化","终点状态"],"voice":"说话方式，一句话概括"}`,
  supporting: `{"items":[{"name":"姓名","role":"定位","relation":"和主角关系","goal":"他自己的目标（不能只是工具人）","exit":"退场方式或去向"}]}  // 至少 3 个`,
  golden_finger: `{"name":"名称","type":"system|relic|bloodline|knowledge|rebirth","trigger":"怎么触发","effect":"能做什么","limits":["限制1","限制2","限制3"],"cost":"每次使用的代价，必须真的疼","weakness":"什么时候它会失效","growthLadder":[{"stage":"阶段名","unlockAtChapter":1,"ability":"解锁什么"}],"revealChapter":1,"antiInflation":"怎么防止后期无敌"}  // limits 至少 3 条且可判定；growthLadder 至少 4 阶；revealChapter ≤ 3`,
  opening_hook: `{"firstScene":"第1章开场画面，具体到一个动作","inciting":"什么事把主角推进故事","firstPayoff":"第一次让读者爽到的点","chapter1End":"第1章末的断章"}`,
  pacing: `{"beats":[{"fromChapter":1,"toChapter":2,"type":"hook|setup|turn|payoff|cliff|reveal|breather","intensity":4,"desc":"这一拍发生什么"}]}  // 覆盖到目标章数，爽点要标 payoff`,
};

export function buildBriefBlock(brief: BriefData, recipe: Recipe | null): string {
  const lines = [
    "【立项信息 · 用户已确认，不得改变】",
    `频道/题材：${brief.channel} · ${brief.genre}${brief.subGenre ? ` · ${brief.subGenre}` : ""}`,
    `体量：${brief.targetChapters} 章 × 约 ${brief.chapterWords} 字`,
    `节奏强度：${policyOf(brief.commercialIntensity).label}`,
    `叙事语气：${brief.tone || "简洁利落"}`,
  ];
  const p = brief.protagonistSeed;
  if (p.name) lines.push(`主角姓名（用户指定，所有块必须原样使用，不得改名）：${p.name}`);
  if (p.archetype) lines.push(`主角原型：${p.archetype}`);
  if (p.want) lines.push(`主角当下目标：${p.want}`);
  if (p.flaw) lines.push(`主角缺陷：${p.flaw}`);
  if (p.bottomLine) lines.push(`主角底线：${p.bottomLine}`);
  if (brief.gfPreference.type) lines.push(`金手指类型：${brief.gfPreference.type}`);
  if (brief.gfPreference.name) lines.push(`金手指倾向：${brief.gfPreference.name}`);
  if (brief.hookPreference.length) lines.push(`读者要看的爽点：${brief.hookPreference.join("、")}`);
  if (brief.mustHave.length) lines.push(`必须出现：${brief.mustHave.join("、")}`);
  if (brief.avoid.length) lines.push(`绝对不要：${brief.avoid.join("、")}`);
  if (brief.freeText.trim()) lines.push(`用户原话（最高优先级）：${brief.freeText.trim()}`);

  if (recipe) {
    lines.push("");
    lines.push("【题材配方 · 行业默认】");
    if (recipe.definition) lines.push(`题材定义：${recipe.definition}`);
    lines.push(`常见套路：${recipe.tropes.join("、")}`);
    lines.push(`推荐爽点：${(recipe.payoffs?.length ? recipe.payoffs : recipe.hooks).join("、")}`);
    lines.push(`禁忌：${recipe.taboos.join("；")}`);
    lines.push(`参考开局（只能借鉴结构，不要照抄句子）：${recipe.firstScene}`);
  } else {
    const cat = brief.genre ? getCategoryDefinition(brief.genre, brief.channel) : null;
    if (cat) {
      lines.push("");
      lines.push("【题材定义 · 实时分类】");
      lines.push(cat.definition);
      lines.push(`常见套路：${cat.tropes.join("、")}`);
      lines.push(`推荐爽点：${cat.payoffs.join("、")}`);
      lines.push(`禁忌：${cat.taboos.join("；")}`);
    }
  }
  return lines.join("\n");
}

export function buildSystemPrompt(
  brief: BriefData,
  recipe: Recipe | null,
  batchKeys: BlockKey[],
  craftText = "",
): string {
  const policy = policyOf(brief.commercialIntensity);
  const skills = renderStageSkills("brief");

  const shapeLines = batchKeys.map((k) => `- ${k}（${BLOCK_LABELS[k]}）：${BLOCK_SHAPE[k]}`).join("\n");

  return [
    "你是一位做了十年的网文主编，熟悉不同频道与题材的读者口味。你的任务是把作者的立项信息，做成一份可以直接开写的策划案。",
    "",
    "【硬性要求】",
    "1. 只输出 JSON，不要任何解释、不要 markdown 代码块。",
    "2. 所有专名（人名/地名/组织/功法/物品）必须在本次输出内部保持一致。",
    "3. 不要写成文学向的自我表达，要写成能吸引人点进来的商品。",
    `4. 节奏按「${policy.label}」来：${policy.note}`,
    "5. 金手指必须有可判定的限制和真实代价；没有代价的金手指视为不合格。",
    "6. 力量体系阶位名字要短（2-4 字），不要用「初级/中级/高级」这种没辨识度的词。",
    "7. 必须遵守【题材配方】里的题材定义与禁忌；不得把书写成别的题材。",
    "8. 爽点必须是具体事件：写清触发条件、主角付出的代价、读者得到什么；禁止只写“打脸”“装逼”这种标签。",
    "9. 主角必须有缺陷和底线；金手指至少写清 1 条限制、1 个代价、1 个弱点。",
    "10. 开局必须具体到人物、地点、动作和冲突；如果给了参考开局，只能借鉴结构，不能照抄句子。",
    "11. 主角必须有具体身份、欲望、缺陷、底线；禁止写成无缺陷的完美人设或纯废柴模板。",
    "12. 如果用户指定了主角姓名，protagonist/supporting 等所有涉及该人物的块必须原样使用该姓名，不得另起名字。",
    "",
    skills,
    ...(craftText ? ["", craftText] : []),
    "",
    "【输出格式】",
    "返回一个 JSON 对象，键必须正好是下面这些，值按给定形状：",
    shapeLines,
    "",
    buildBriefBlock(brief, recipe),
  ].join("\n");
}

export function buildUserPrompt(batchKeys: BlockKey[], prev: Record<string, unknown>): string {
  const keys = batchKeys.map((k) => `"${k}"`).join("、");
  const parts = [`请输出 ${keys}。`];
  const prevKeys = Object.keys(prev);
  if (prevKeys.length) {
    parts.push("");
    parts.push("【已经定稿的部分，不得与之矛盾】");
    parts.push(JSON.stringify(prev, null, 2));
  }
  return parts.join("\n");
}

/** 生成失败时回喂的修复指令 */
export function buildRepairPrompt(raw: string, error: string): string {
  return [
    "你上一次的输出没有通过校验。",
    `错误：${error}`,
    "",
    "上一次输出：",
    raw.slice(0, 4000),
    "",
    "请只修掉这些错误，重新输出完整的 JSON 对象。不要解释。",
  ].join("\n");
}
