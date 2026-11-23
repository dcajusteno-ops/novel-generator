import { z } from "zod";

/** 13 块总览的结构定义。校验失败就是模型没按格式来，直接回喂错误重试。 */

export const BLOCK_KEYS = [
  "title",
  "blurb",
  "selling_point",
  "logline",
  "main_arc",
  "world",
  "power_system",
  "factions",
  "protagonist",
  "supporting",
  "golden_finger",
  "opening_hook",
  "pacing",
] as const;

export type BlockKey = (typeof BLOCK_KEYS)[number];

export const BLOCK_LABELS: Record<BlockKey, string> = {
  title: "书名",
  blurb: "简介",
  selling_point: "卖点",
  logline: "一句话故事",
  main_arc: "主线走向",
  world: "世界观",
  power_system: "力量体系",
  factions: "势力",
  protagonist: "主角",
  supporting: "配角群",
  golden_finger: "金手指",
  opening_hook: "开篇构想",
  pacing: "爽点节奏",
};

export const titleSchema = z.object({
  candidates: z
    .array(
      z.object({
        text: z.string().min(4).max(20),
        why: z.string().min(4).max(60),
      }),
    )
    .min(3)
    .max(6),
});

export const blurbSchema = z.object({
  candidates: z
    .array(
      z.object({
        text: z.string().min(40).max(220),
      }),
    )
    .min(2)
    .max(4),
});

export const sellingPointSchema = z.object({
  oneLine: z.string().min(8).max(60),
  targetReader: z.string().min(4).max(80),
  differentiator: z.string().min(6).max(120),
});

export const loglineSchema = z.object({
  text: z.string().min(15).max(120),
});

export const mainArcSchema = z.object({
  acts: z
    .array(
      z.object({
        name: z.string().min(2).max(20),
        goal: z.string().min(6).max(80),
        turn: z.string().min(6).max(100),
      }),
    )
    .min(3)
    .max(5),
  ending: z.string().min(10).max(160),
  stakes: z.string().min(6).max(120),
});

export const worldSchema = z.object({
  oneLine: z.string().min(8).max(100),
  rules: z
    .array(
      z.object({
        // 规则名是「标签」，越短越好记（窍可夺 / 账簿须登记），别逼模型写长句
        rule: z.string().min(2).max(60),
        constraint: z.string().min(4).max(80),
        consequence: z.string().min(4).max(100),
      }),
    )
    .min(3)
    .max(6),
  geography: z.string().min(8).max(200),
  history: z.string().min(8).max(200),
  taboos: z.array(z.string().min(2).max(60)).min(1).max(5),
});

export const powerSystemSchema = z.object({
  // 单字资源名在这类题材里很常见（气 / 窍 / 灵），不要卡 min 2
  resource: z.string().min(1).max(30),
  levels: z
    .array(
      z.object({
        name: z.string().min(1).max(16),
        desc: z.string().min(4).max(60),
      }),
    )
    .min(5)
    .max(12),
  ceiling: z.string().min(6).max(100),
});

export const factionsSchema = z.preprocess(
  // 模型经常直接把数组当块内容返回，这里统一包成 { items: [...] }
  (v) => (Array.isArray(v) ? { items: v } : v),
  z.object({
    items: z
      .array(
        z.object({
          name: z.string().min(2).max(20),
          stance: z.string().min(2).max(30),
          goal: z.string().min(4).max(60),
          firstAppearEstimate: z.number().int().min(1).max(3000), // 长篇（500 章以上）里势力可能几百章后才登场
        }),
      )
      .min(2)
      .max(6),
  }),
);

export const protagonistSchema = z.object({
  name: z.string().min(1).max(12),
  identity: z.string().min(2).max(40),
  want: z.string().min(6).max(80),
  flaw: z.string().min(6).max(80),
  bottomLine: z.string().min(4).max(60),
  arc: z.array(z.string().min(6).max(80)).min(3).max(5),
  voice: z.string().min(6).max(80),
});

export const supportingSchema = z.preprocess(
  (v) => (Array.isArray(v) ? { items: v } : v),
  z.object({
    items: z
      .array(
        z.object({
          name: z.string().min(1).max(12),
          role: z.string().min(2).max(20),
          relation: z.string().min(2).max(40),
          goal: z.string().min(4).max(60),
          exit: z.string().min(2).max(40),
        }),
      )
      .min(3)
      .max(8),
  }),
);

export const goldenFingerSchema = z.object({
  name: z.string().min(2).max(20),
  type: z.string().min(2).max(20),
  trigger: z.string().min(4).max(60),
  effect: z.string().min(6).max(100),
  limits: z.array(z.string().min(4).max(60)).min(3).max(6),
  cost: z.string().min(4).max(80),
  weakness: z.string().min(4).max(80),
  growthLadder: z
    .array(
      z.object({
        stage: z.string().min(1).max(8),
        unlockAtChapter: z.number().int().min(1).max(3000), // 同上：跟目标章数走，别卡在 300
        ability: z.string().min(4).max(60),
      }),
    )
    .min(4)
    .max(8),
  revealChapter: z.number().int().min(1).max(3),
  antiInflation: z.string().min(6).max(100),
});

export const openingHookSchema = z.object({
  firstScene: z.string().min(15).max(180),
  inciting: z.string().min(10).max(120),
  firstPayoff: z.string().min(10).max(120),
  chapter1End: z.string().min(8).max(100),
});

export const pacingSchema = z.object({
  beats: z
    .array(
      z.object({
        fromChapter: z.number().int().min(1),
        toChapter: z.number().int().min(1),
        type: z.enum(["hook", "setup", "turn", "payoff", "cliff", "reveal", "breather"]),
        intensity: z.number().int().min(1).max(5),
        desc: z.string().min(4).max(60),
      }),
    )
    .min(4)
    .max(20),
});

export const BLOCK_SCHEMAS: Record<BlockKey, z.ZodTypeAny> = {
  title: titleSchema,
  blurb: blurbSchema,
  selling_point: sellingPointSchema,
  logline: loglineSchema,
  main_arc: mainArcSchema,
  world: worldSchema,
  power_system: powerSystemSchema,
  factions: factionsSchema,
  protagonist: protagonistSchema,
  supporting: supportingSchema,
  golden_finger: goldenFingerSchema,
  opening_hook: openingHookSchema,
  pacing: pacingSchema,
};

/** 分三批生成：先立骨架，再世界，再人物；批次过大会被输出上限截断，导致后几块直接缺失。 */
export const BATCHES: { id: string; keys: BlockKey[]; label: string }[] = [
  {
    id: "core",
    label: "核心方向",
    keys: ["title", "blurb", "selling_point", "logline", "main_arc", "opening_hook", "pacing"],
  },
  {
    id: "world",
    label: "世界与规则",
    keys: ["world", "power_system", "factions"],
  },
  {
    id: "cast",
    label: "人物与金手指",
    keys: ["protagonist", "supporting", "golden_finger"],
  },
];

export function validateBlock(key: BlockKey, value: unknown): { ok: true } | { ok: false; error: string } {
  const r = BLOCK_SCHEMAS[key].safeParse(value);
  if (r.success) return { ok: true };
  const issues = r.error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("；");
  return { ok: false, error: issues };
}

function getPath(root: unknown, path: (string | number)[]): unknown {
  let cur: unknown = root;
  for (const p of path) {
    if (cur == null) return undefined;
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur;
}

function setPath(root: unknown, path: (string | number)[], next: unknown): void {
  if (path.length === 0) return;
  let cur: unknown = root;
  for (let i = 0; i < path.length - 1; i++) {
    if (cur == null) return;
    cur = (cur as Record<string | number, unknown>)[path[i]];
  }
  if (cur == null) return;
  (cur as Record<string | number, unknown>)[path[path.length - 1]] = next;
}

/**
 * 模型输出格式修复：只处理「超长 / 超量」这类纯格式问题。
 * 字数上限在提示词里说了模型也经常超，直接整块判死会让用户看到一个永远空着的块；
 * 这里按 zod 报的 maximum 截断/切片，再交给正式校验。
 */
export function coerceBlock(key: BlockKey, value: unknown): unknown {
  const schema = BLOCK_SCHEMAS[key];
  for (let round = 0; round < 8; round++) {
    const r = schema.safeParse(value);
    if (r.success) return value;
    let changed = false;
    for (const issue of r.error.issues) {
      const max = (issue as { maximum?: unknown }).maximum;
      if (issue.code !== "too_big" || typeof max !== "number" || issue.path.length === 0) continue;
      if (issue.type === "string") {
        const s = getPath(value, issue.path);
        if (typeof s === "string" && s.length > max) {
          setPath(value, issue.path, s.slice(0, Math.max(1, max - 1)) + "…");
          changed = true;
        }
      } else if (issue.type === "array") {
        const a = getPath(value, issue.path);
        if (Array.isArray(a) && a.length > max) {
          setPath(value, issue.path, a.slice(0, max));
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return value;
}
