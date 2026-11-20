import fs from "node:fs";
import path from "node:path";
import { SKILLS_DIR } from "../config/paths.ts";
import { stageSkillPlan, type StageSkills } from "./manifest.ts";

export interface SkillSection {
  id: string;
  skill: string;
  file: string;
  title: string;
  chars: number;
  tags: string[];
  text: string;
}

let cache: SkillSection[] | null = null;
let index: Map<string, SkillSection> | null = null;

function loadAll(): SkillSection[] {
  if (cache) return cache;
  const file = path.join(SKILLS_DIR, "sections.json");
  if (!fs.existsSync(file)) {
    throw new Error(
      `技能索引缺失：${file}\n请先运行 node scripts/build-skills-index.mjs`,
    );
  }
  cache = JSON.parse(fs.readFileSync(file, "utf8")) as SkillSection[];
  index = new Map(cache.map((s) => [s.id, s]));
  return cache;
}

export function listSections(): SkillSection[] {
  return loadAll();
}

export function getSection(id: string): SkillSection | null {
  loadAll();
  return index?.get(id) ?? null;
}

/**
 * 渲染某个 stage 需要注入的技能文本。
 * 超预算直接抛错 —— 宁可构建期炸，也不要静默吃掉正文的 token 预算。
 */
export function renderStageSkills(stage: StageSkills): string {
  const plan = stageSkillPlan(stage);
  const parts: string[] = [plan.intro, ""];
  const missing: string[] = [];
  let total = plan.intro.length;

  for (const id of plan.sections) {
    const s = getSection(id);
    if (!s) {
      missing.push(id);
      continue;
    }
    parts.push(s.text.trim(), "");
    total += s.chars + 2;
  }

  if (missing.length) {
    throw new Error(`技能小节缺失：${missing.join(", ")}（stage=${stage}）`);
  }
  if (total > plan.budget) {
    throw new Error(
      `技能文本超出预算：stage=${stage} 用了 ${total} 字，预算 ${plan.budget} 字。\n` +
        `请在 manifest.ts 里删减小节，或调大 budget（但这会挤占正文上下文）。`,
    );
  }
  return parts.join("\n").trim();
}

/** 给 UI 用：这个 stage 到底注入了哪些方法论（可解释性） */
export function describeStageSkills(stage: StageSkills): {
  id: string;
  title: string;
  chars: number;
  over: boolean;
}[] {
  const plan = stageSkillPlan(stage);
  return plan.sections.map((id) => {
    const s = getSection(id);
    return { id, title: s?.title ?? "(缺失)", chars: s?.chars ?? 0, over: !s };
  });
}

/** 按 tag 找小节（给「我想看技能原文」这类入口用） */
export function findSectionsByTag(tag: string): SkillSection[] {
  return loadAll().filter((s) => s.tags.includes(tag));
}
