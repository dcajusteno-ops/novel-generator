/**
 * 两个内置技能的冲突裁决表。
 *
 * 为什么要有这个文件：`webnovel-write` 和 `novel-writing` 在「爽点/钩子该不该按公式」上
 * 是**直接矛盾**的。如果只在文档里写一句"以 xx 为准"，实现时一定会左右互搏。
 * 这里把每条裁决落成代码常量，gates / prompt 都从这里取值，改口径只改一处。
 */

export type CommercialIntensity = "strong" | "standard" | "soft";

export interface IntensityPolicy {
  label: string;
  /** 每 N 章必须有一次可见的爽点（0 = 不硬性要求） */
  payoffEvery: number;
  /** 章末钩子的强度要求 */
  hook: "hard" | "soft" | "none";
  /** 单章汉字数区间 */
  words: [number, number];
  /** 连续多少章无爽点判打回 */
  maxDryStreak: number;
  note: string;
}

export const INTENSITY_POLICY: Record<CommercialIntensity, IntensityPolicy> = {
  strong: {
    label: "强（番茄 / 七猫）",
    payoffEvery: 2,
    hook: "hard",
    words: [2000, 2500],
    maxDryStreak: 2,
    note: "免费站靠追读率吃饭，节奏最快：每 2 章一次可见胜利，章末必须断章。",
  },
  standard: {
    label: "标准（起点 / 晋江）",
    payoffEvery: 3,
    hook: "hard",
    words: [2500, 3500],
    maxDryStreak: 3,
    note: "付费站允许铺陈，但仍要章末钩子。",
  },
  soft: {
    label: "弱（出版 / 文学向）",
    payoffEvery: 0,
    hook: "soft",
    words: [1800, 4000],
    maxDryStreak: 0,
    note: "走 novel-writing 的 style-guide：不逐章套固定节奏，允许铺垫章，只要求软钩子。",
  },
};

export interface SkillConflict {
  id: string;
  topic: string;
  a: { source: string; claim: string };
  b: { source: string; claim: string };
  resolution: string;
}

/** 实现时必须遵守的裁决。UI 的「技能说明」页也直接渲染这张表。 */
export const SKILL_CONFLICTS: SkillConflict[] = [
  {
    id: "B1",
    topic: "爽点与钩子是否按固定公式",
    a: {
      source: "novel-writing/style-guide.md §通用规则 6",
      claim: "长篇各章的字数、节奏与收尾随剧情起伏，不逐章套用固定的爆点、钩子或字数公式。",
    },
    b: {
      source: "webnovel-write/pipeline-long.md §五、六",
      claim: "每 2–3 章必须有一次可见的胜利/打脸/获得；章末必须有钩子。",
    },
    resolution:
      "引入 commercial_intensity 三档。番茄默认 strong（每 2 章爽点 + 硬钩子）；起点默认 standard（每 3 章）；只有 soft 才走 style-guide 那套。档位在立项第 5 步选择，切换会记 stage_run。",
  },
  {
    id: "B2",
    topic: "解释腔门禁阈值",
    a: {
      source: "webnovel-write/deslop.md §病症 2",
      claim: "单章解释腔 ≤6 处。",
    },
    b: {
      source: "python scripts/novel.py 的 EXPLAIN 词表",
      claim: "词表包含「因为 / 所以 / 于是 / 只好 / 只能」，这类连词在 2500 字中文里天然 10+ 处。",
    },
    resolution:
      "拆两档：EXPLAIN_HARD（这意味着 / 也就是说 / 换句话说 / 这说明 / 之所以…是因为）硬门禁 ≤3 处；EXPLAIN_SOFT（因为 / 所以 / 于是）只做提示，不计入门禁。",
  },
  {
    id: "B3",
    topic: "AI 味词表重复计数",
    a: {
      source: "novel.py check 实现",
      claim: "对 60 个词逐个 str.count，子串会被重复计。",
    },
    b: {
      source: "实测",
      claim: "静静 ⊂ 静静地、仿佛 ⊂ 空气仿佛凝固、仿佛 ⊂ 仿佛在诉说、莫名 ⊂ 莫名地、与此同时 ⊂ 与此同时的。",
    },
    resolution:
      "改为最长匹配、不重叠扫描。不能简单删掉短词——「仿佛」单独出现时必须仍被计入。",
  },
  {
    id: "B4",
    topic: "对话段占比统计口径",
    a: {
      source: "novel.py 的 DIALOG 正则",
      claim: "只匹配以引号开头的段落。",
    },
    b: {
      source: "实际中文小说写法",
      claim: "大量对话是「张三说：“……”」——段落以人名开头，会被漏算，导致对话占比被低估。",
    },
    resolution:
      "改为「段内引号内容占该段汉字数 ≥30% 即判为对话段」。对拍脚本必须能解释这个差异。",
  },
  {
    id: "B5",
    topic: "存储形态",
    a: { source: "novel-writing", claim: "用 novel/<书名>/ 文件树 + state.json。" },
    b: { source: "本项目", claim: "用 SQLite（node:sqlite）。" },
    resolution:
      "DB 是唯一真相源，文件系统只做导入/导出。绝不双写——双写必然分叉。导出格式兼容技能目录，便于外部 agent 接手。",
  },
  {
    id: "B6",
    topic: "两个技能能力重叠",
    a: { source: "webnovel-write", claim: "有具体阈值与执行流程（门禁、去AI味、单章模板）。" },
    b: { source: "novel-writing", claim: "有档案结构与文风体系（声线卡、style-guide、反馈追踪）。" },
    resolution:
      "webnovel-write = 方法与门禁主源；novel-writing = 文风与档案结构补充。冲突时以 webnovel-write 的硬指标为准，例外由 commercial_intensity 调节。",
  },
  {
    id: "B7",
    topic: "字数口径",
    a: { source: "两技能", claim: "用 CJK 汉字数统计。" },
    b: { source: "番茄/起点后台", claim: "按含标点字符数统计。" },
    resolution: "内部统一存 CJK 汉字数；UI 与导出同时展示两个值，避免「字数对不上」的客诉。",
  },
];

export function policyOf(intensity: CommercialIntensity | string | null | undefined): IntensityPolicy {
  const key = (intensity ?? "strong") as CommercialIntensity;
  return INTENSITY_POLICY[key] ?? INTENSITY_POLICY.strong;
}
