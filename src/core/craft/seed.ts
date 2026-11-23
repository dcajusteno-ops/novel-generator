import type { Db } from "../db/driver.ts";
import { STAGE_SKILLS, type StageSkills } from "../skills/manifest.ts";
import { listSections } from "../skills/loader.ts";
import { BUILTIN_RECIPES } from "../recipes/builtin.ts";
import { FANQIE_CATEGORY_DEFINITIONS } from "../recipes/categories.ts";
import { upsertCraftDoc } from "./store.ts";
import { seedFromMethods } from "./methods.ts";

/**
 * 内置知识播种：把项目里已有的「技能小节」和「题材配方」搬进知识库，
 * 让用户第一次打开知识库就有内容可检索，而不是面对一张空表。
 *
 * 全部用 (source, source_ref) 幂等：重复点只更新，不会堆重复条目；
 * 用户锁定或改过的条目不会被覆盖（upsertCraftDoc 里 locked 直接跳过）。
 */

const STAGE_PRIORITY: StageSkills[] = [
  "chapter",
  "chapter.outline",
  "outline",
  "volume",
  "brief",
  "opening.plan",
  "opening.draft",
  "chapter.deslop",
  "chapter.audit",
  "wholebook.audit",
];

function stagesOfSection(sectionId: string): StageSkills[] {
  return STAGE_PRIORITY.filter((stage) => STAGE_SKILLS[stage].sections.includes(sectionId));
}

function stageForSection(sectionId: string): string {
  const stages = stagesOfSection(sectionId);
  return stages[0] ?? "any";
}

export interface SeedResult {
  created: number;
  updated: number;
  skills: number;
  recipes: number;
  categories: number;
  methods: number;
  total: number;
}

/** 从 src/core/skills/sections.json 导入「写作方法论」小节 */
export function seedFromSkills(db: Db): { created: number; updated: number; total: number } {
  let created = 0;
  let updated = 0;
  let total = 0;
  for (const section of listSections()) {
    if (!section.text.trim()) continue;
    const stages = stagesOfSection(section.id);
    // 填空模板（「角色：<名字>」「____」）不是方法论，单独归类并降权，
    // 否则焦点检索失败时的兜底会把它们塞进 prompt。
    const isTemplate = /_{3,}|<[^>]{1,10}>/.test(section.text);
    const res = upsertCraftDoc(db, {
      kind: isTemplate ? "template" : "methodology",
      title: section.title,
      summary: section.text
        .replace(/[#>*`]/g, "")
        .replace(/_{3,}/g, "…")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200),
      body: section.text,
      tags: [...section.tags, ...stages.map((s) => `stage:${s}`)],
      stage: stageForSection(section.id),
      source: "skills",
      sourceRef: `skills:${section.id}`,
      importance: isTemplate ? 2 : stages.length >= 3 ? 4 : 3,
    });
    total++;
    if (res.created) created++;
    else updated++;
  }
  return { created, updated, total };
}

function recipeBody(recipe: (typeof BUILTIN_RECIPES)[number]): string {
  const lines = [
    recipe.definition ? `题材定义：${recipe.definition}` : "",
    recipe.why ? `为什么写：${recipe.why}` : "",
    recipe.tropes.length ? `常见套路：${recipe.tropes.join("、")}` : "",
    (recipe.payoffs?.length ?? 0) ? `推荐爽点：${recipe.payoffs!.join("、")}` : recipe.hooks.length ? `钩子参考：${recipe.hooks.join("、")}` : "",
    recipe.taboos.length ? `禁忌：${recipe.taboos.join("；")}` : "",
    `参考开局（只借鉴结构，不要照抄句子）：${recipe.firstScene}`,
    recipe.protagonistSeeds?.length
      ? `主角种子：${recipe.protagonistSeeds.map((p) => `${p.archetype}（想要：${p.want}；缺陷：${p.flaw}）`).join("；")}`
      : "",
  ];
  return lines.filter(Boolean).join("\n\n");
}

/** 内置题材配方 → 「题材模板」 */
export function seedFromRecipes(db: Db): { created: number; updated: number; total: number } {
  let created = 0;
  let updated = 0;
  for (const recipe of BUILTIN_RECIPES) {
    const res = upsertCraftDoc(db, {
      kind: "template",
      title: `${recipe.label}`,
      summary: recipe.why || recipe.definition?.slice(0, 120) || "",
      body: recipeBody(recipe),
      tags: [recipe.channel, recipe.genre, recipe.subGenre, ...recipe.tropes.slice(0, 6)],
      channel: recipe.channel,
      genre: recipe.genre,
      stage: "brief",
      source: "builtin",
      sourceRef: `recipe:${recipe.id}`,
      importance: 4,
    });
    if (res.created) created++;
    else updated++;
  }
  return { created, updated, total: BUILTIN_RECIPES.length };
}

/** 番茄分类定义 → 「题材模板」（没有内置配方的题材靠它兜底） */
export function seedFromCategories(db: Db): { created: number; updated: number; total: number } {
  let created = 0;
  let updated = 0;
  for (const cat of FANQIE_CATEGORY_DEFINITIONS) {
    const res = upsertCraftDoc(db, {
      kind: "template",
      title: `分类 · ${cat.name}`,
      summary: cat.definition.slice(0, 160),
      body: [
        `题材定义：${cat.definition}`,
        `常见套路：${cat.tropes.join("、")}`,
        `推荐爽点：${cat.payoffs.join("、")}`,
        `禁忌：${cat.taboos.join("；")}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      tags: [cat.channel, cat.name, ...cat.tropes.slice(0, 6)],
      channel: cat.channel,
      genre: cat.name,
      stage: "brief",
      source: "builtin",
      sourceRef: `category:${cat.channel}:${cat.name}`,
      importance: 3,
    });
    if (res.created) created++;
    else updated++;
  }
  return { created, updated, total: FANQIE_CATEGORY_DEFINITIONS.length };
}

/** 一键播种（技能库 + 配方 + 分类 + 内置网文方法论） */
export function seedCraftLibrary(db: Db): SeedResult {
  const skills = seedFromSkills(db);
  const recipes = seedFromRecipes(db);
  const categories = seedFromCategories(db);
  const methods = seedFromMethods(db);
  return {
    created: skills.created + recipes.created + categories.created + methods.created,
    updated: skills.updated + recipes.updated + categories.updated + methods.updated,
    skills: skills.total,
    recipes: recipes.total,
    categories: categories.total,
    methods: methods.total,
    total: skills.total + recipes.total + categories.total + methods.total,
  };
}
