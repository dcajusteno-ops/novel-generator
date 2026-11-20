/**
 * stage → 技能小节映射。
 *
 * 关键设计：只取需要的 H2 小节，不整篇塞。
 * `craft.md` 有 14 节 2657 字，写一章实际只用 6 节约 1400 字 —— 这是 token 成本的控制点。
 * 每个 stage 有硬预算，超出直接抛错（在 M2 的构建期与运行期都会被检查）。
 */

export type StageSkills =
  | "brief"
  | "opening.plan"
  | "opening.draft"
  | "chapter"
  | "chapter.deslop"
  | "chapter.audit"
  | "chapter.outline"
  | "outline"
  | "volume"
  | "wholebook.audit";

export interface StageSkillPlan {
  /** sections.json 里的小节 id */
  sections: string[];
  /** 字符预算（含标题拼接），超出即失败 */
  budget: number;
  /** 注入到 prompt 的开头说明 */
  intro: string;
}

export const STAGE_SKILLS: Record<StageSkills, StageSkillPlan> = {
  brief: {
    sections: ["market.2", "market.4", "market.5", "market.6"],
    budget: 1500,
    intro: "【选题与平台口径】方向和书名/简介必须按下面的平台规律来，不要写文学向的自我表达。",
  },
  "opening.plan": {
    sections: ["pipeline-long.3", "quality-gates.2"],
    budget: 1200,
    intro: "【黄金三章标准】三章分工不能混，这是决定读者留不留的唯一关口。",
  },
  "opening.draft": {
    sections: ["craft.2", "craft.4", "craft.6", "craft.9", "craft.10", "pipeline-long.5", "style-guide.2"],
    budget: 2400,
    intro: "【开篇写法】按单章模板的 6 段骨架写，前 100 字必须进冲突。",
  },
  chapter: {
    sections: ["craft.2", "craft.4", "craft.6", "craft.10", "craft.13", "pipeline-long.5", "style-guide.2"],
    budget: 2000,
    intro: "【本章写法】6 段骨架 + 单一视角 + 章末断章，别写总结句。",
  },
  "chapter.deslop": {
    sections: ["deslop.2", "deslop.3", "deslop.4", "deslop.5", "deslop.6", "deslop.7", "deslop.8", "deslop.9", "deslop.10"],
    budget: 2000,
    intro: "【去 AI 味改写】只改表达，不改情节；用户手写的句子默认保留。",
  },
  "chapter.audit": {
    sections: ["quality-gates.3", "quality-gates.4"],
    budget: 1000,
    intro: "【审稿口径】按五维打分，毒点一票否决，一次最多报 8 条，每条必须给改法。",
  },
  "chapter.outline": {
    sections: ["quality-gates.2", "pipeline-long.6", "pipeline-long.7"],
    budget: 1400,
    intro: "【章纲口径】每章必须有爽点或钩子，连续 3 章只铺垫会被打回。",
  },
  outline: {
    sections: ["pipeline-long.4", "pipeline-long.9", "quality-gates.5"],
    budget: 1100,
    intro: "【全书结构】卷末主角实力/身份/势力至少变一样，否则读者觉得白看。",
  },
  volume: {
    sections: ["pipeline-long.4", "quality-gates.5"],
    budget: 800,
    intro: "【卷纲口径】卷末状态必须和卷首不同，压力必须比上一卷大。",
  },
  "wholebook.audit": {
    sections: ["quality-gates.5", "quality-gates.6"],
    budget: 500,
    intro: "【整书体检】按整书口径查主线、伏笔、战力、重复、节奏、结尾。",
  },
};

export function stageSkillPlan(stage: StageSkills): StageSkillPlan {
  const p = STAGE_SKILLS[stage];
  if (!p) throw new Error(`未定义技能映射的 stage: ${stage}`);
  return p;
}
