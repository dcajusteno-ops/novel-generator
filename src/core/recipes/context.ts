import type { Db } from "../db/driver.ts";
import { getProject } from "../db/repos/project.ts";
import { getCategoryDefinition } from "./categories.ts";
import { BUILTIN_RECIPES, type Recipe } from "./builtin.ts";

/**
 * 取项目对应的题材配方。
 * 优先读库（用户可能改过配方），库里的 payload 缺 definition 时回退到内置最新版，
 * 避免老库/未重新 seed 时题材契约丢失。
 */
export function getRecipeForProject(projectId: string, db: Db): Recipe | null {
  const p = getProject(projectId, db);
  if (!p) return null;
  if (!p.genre) return null;

  const row = db
    .prepare(`SELECT payload_json FROM genre_recipe WHERE genre = ? AND sub_genre = ? LIMIT 1`)
    .get(p.genre, p.sub_genre ?? "") as unknown as { payload_json: string } | undefined;

  if (row) {
    try {
      const parsed = JSON.parse(row.payload_json) as Recipe;
      const fresh = BUILTIN_RECIPES.find((r) => r.id === parsed.id);
      if (!parsed.definition && fresh?.definition) parsed.definition = fresh.definition;
      if (!parsed.payoffs?.length && fresh?.payoffs?.length) parsed.payoffs = fresh.payoffs;
      return parsed;
    } catch {
      /* 落到内置 */
    }
  }

  return (
    BUILTIN_RECIPES.find(
      (r) => r.genre === p.genre && (r.subGenre === (p.sub_genre ?? "") || !p.sub_genre),
    ) ?? null
  );
}

/**
 * 贯穿全文的题材契约。
 * 总览、卷纲、章纲、正文都把它放在上下文里，模型就不容易把书写成别的题材。
 */
export function genreContract(projectId: string, db: Db): string {
  const r = getRecipeForProject(projectId, db);
  if (r) {
    return [
      `【题材契约 · ${r.label}】`,
      r.definition ?? r.why,
      `常见套路：${r.tropes.join("、")}`,
      `推荐爽点：${(r.payoffs?.length ? r.payoffs : r.hooks).join("、")}`,
      `禁忌：${r.taboos.join("；")}`,
      "这是本书的题材边界：总览、卷纲、章纲、正文都必须遵守，不得偏离成别的题材。",
    ].join("\n");
  }

  // 实时分类没有内置配方时，用 34 分类定义兜底
  const p = getProject(projectId, db);
  const cat = p?.genre ? getCategoryDefinition(p.genre, p.channel ?? undefined) : null;
  if (!cat) return "";
  return [
    `【题材契约 · ${cat.channel} · ${cat.name}】`,
    cat.definition,
    `常见套路：${cat.tropes.join("、")}`,
    `推荐爽点：${cat.payoffs.join("、")}`,
    `禁忌：${cat.taboos.join("；")}`,
    "这是本书的题材边界：总览、卷纲、章纲、正文都必须遵守，不得偏离成别的题材。",
  ].join("\n");
}
