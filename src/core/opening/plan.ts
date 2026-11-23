import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { renderStageSkills } from "../skills/loader.ts";
import { renderCraftForProject } from "../craft/retrieval.ts";
import { getProject } from "../db/repos/project.ts";
import { getProtagonistName } from "../db/repos/brief.ts";
import { genreContract } from "../recipes/context.ts";
import { registerOutlineForeshadows } from "../outline/foreshadowSync.ts";
import { MAX_TARGET } from "../chapters/budget.ts";
import { foreshadowActionSchema, itemStatusSchema, tolerantEnum } from "../schema/tolerant.ts";

export const HOOK_TYPES = [
  "话说一半",
  "门被推开",
  "东西到手但不对",
  "反常识画面",
  "身份揭穿一半",
  "时间压力",
] as const;

export const BEAT_TYPES = ["hook", "setup", "turn", "payoff", "cliff", "reveal"] as const;

/** 模型偶尔把钩子类型写长（「话说一半就停」），宽松匹配到最近的一类，别整批报废 */
export const hookTypeSchema = tolerantEnum(HOOK_TYPES, { label: "章末钩子类型", loose: true });

/** 节拍类型：允许模型写中文说法 */
export const beatTypeSchema = tolerantEnum(BEAT_TYPES, {
  label: "节拍类型",
  aliases: {
    钩子: "hook",
    悬念: "hook",
    铺垫: "setup",
    伏笔: "setup",
    转折: "turn",
    反转: "turn",
    回报: "payoff",
    爽点: "payoff",
    兑现: "payoff",
    断章: "cliff",
    卡点: "cliff",
    揭秘: "reveal",
  },
});

export const contractSchema = z.object({
  coreConflict: z.string().min(8).max(100),
  gfReveal: z.object({
    chapter: z.number().int().min(1).max(3),
    mode: z.string().min(4).max(60),
    firstEffect: z.string().min(6).max(100),
    cost: z.string().min(4).max(80),
  }),
  firstPayoff: z.object({
    chapter: z.number().int().min(1).max(3),
    type: z.string().min(2).max(20),
  }),
  stakes: z.string().min(6).max(120),
  protagonistDecision: z.string().min(6).max(100),
  forbidden: z.array(z.string().min(3).max(40)).min(1).max(6),
  wordBudget: z.array(z.number().int().min(600).max(MAX_TARGET)).length(3),
});

/** 单拍结构。独立出来是因为章拍改成"一次只生成一章"，复用它 */
export const beatItemSchema = z.object({
  beatType: beatTypeSchema,
  goal: z.string().min(4).max(60),
  conflict: z.string().min(4).max(100),
  emotion: z.string().max(30).optional(),
  wordBudget: z.number().int().min(200).max(2500),
  cast: z.array(z.string().min(1).max(12)).max(6),
  foreshadowOps: z
    .array(
      z.object({
        key: z.string().min(2).max(20),
        // 小模型常把「回收」写成 reveal，语义等同 payoff，别因为这个卡住
        action: z
          .enum(["plant", "advance", "payoff", "reveal"])
          .transform((v) => (v === "reveal" ? ("payoff" as const) : v)),
      }),
    )
    .max(4)
    .optional(),
  mustHit: z.array(z.string().min(3).max(60)).min(1).max(5),
});

export const beatsSchema = z.object({
  chapters: z
    .array(
      z.object({
        chapterIdx: z.number().int().min(1).max(3),
        hookType: hookTypeSchema,
        hookText: z.string().min(4).max(160),
        beats: z.array(beatItemSchema).min(3).max(6),
      }),
    )
    .length(3),
});

export type OpeningContract = z.infer<typeof contractSchema>;
export type OpeningBeats = z.infer<typeof beatsSchema>;

export const planResponseSchema = z.object({
  contract: contractSchema,
  beats: beatsSchema,
});

/** 拆开调用用：契约 + 三章断章；字数预算由服务端按项目配置填，不让模型算 */
export const contractCallSchema = z.object({
  contract: contractSchema.omit({ wordBudget: true }),
  hooks: z
    .array(
      z.object({
        chapterIdx: z.number().int().min(1).max(3),
        hookType: hookTypeSchema,
        hookText: z.string().min(4).max(160),
      }),
    )
    .optional(),
});

/** 一次只要一章的拍表，输出小得多，小模型也能稳定给全 */
export const chapterBeatsSchema = z.object({
  beats: z.array(beatItemSchema).min(3).max(6),
});

export interface ValidationIssue {
  level: "error" | "warn";
  field: string;
  message: string;
}

/** 三章分工的硬校验：这是"第 1 章定生死"的落地 */
export function validatePlan(p: z.infer<typeof planResponseSchema>): ValidationIssue[] {
  const out: ValidationIssue[] = [];

  if (p.contract.gfReveal.chapter > 3) {
    out.push({ level: "error", field: "gfReveal", message: "金手指必须在 3 章内亮相" });
  }
  const hooks = p.beats.chapters.map((c) => c.hookType);
  if (new Set(hooks).size !== hooks.length) {
    out.push({ level: "error", field: "hookType", message: `三章断章类型重复：${hooks.join(" / ")}` });
  }
  const ch1 = p.beats.chapters.find((c) => c.chapterIdx === 1);
  if (ch1 && !ch1.beats.some((b) => b.beatType === "hook" || b.beatType === "setup")) {
    out.push({ level: "warn", field: "ch1", message: "第 1 章没有 hook/setup 拍，开场可能不够快" });
  }
  const ch2 = p.beats.chapters.find((c) => c.chapterIdx === 2);
  if (ch2 && !ch2.beats.some((b) => b.beatType === "payoff")) {
    out.push({ level: "error", field: "ch2", message: "第 2 章必须有一次小胜（payoff）" });
  }
  const ch3 = p.beats.chapters.find((c) => c.chapterIdx === 3);
  if (ch3 && !ch3.beats.some((b) => b.beatType === "reveal" || b.beatType === "turn")) {
    out.push({ level: "warn", field: "ch3", message: "第 3 章没有 turn/reveal，敌人可能不够明确" });
  }
  const total = p.contract.wordBudget.reduce((a, b) => a + b, 0);
  for (const c of p.beats.chapters) {
    const sum = c.beats.reduce((a, b) => a + b.wordBudget, 0);
    const target = p.contract.wordBudget[c.chapterIdx - 1];
    if (Math.abs(sum - target) > target * 0.25) {
      out.push({
        level: "warn",
        field: `ch${c.chapterIdx}.budget`,
        message: `第 ${c.chapterIdx} 章拍内字数 ${sum} 与章预算 ${target} 偏差超 25%`,
      });
    }
  }
  void total;
  return out;
}

async function buildPrompt(projectId: string, db: Db): Promise<{ rules: string; user: string; chapterWords: number }> {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");

  const gf = db.prepare(`SELECT name, summary, rules_json, reveal_chapter FROM golden_finger WHERE project_id = ?`).get(projectId) as unknown as
    | { name: string; summary: string; rules_json: string; reveal_chapter: number }
    | undefined;
  const chars = db
    .prepare(`SELECT name, role, profile_json FROM character WHERE project_id = ? ORDER BY role`)
    .all(projectId) as unknown as { name: string; role: string; profile_json: string }[];
  const arcs = db
    .prepare(`SELECT kind, summary FROM story_arc WHERE project_id = ? ORDER BY ordinal`)
    .all(projectId) as unknown as { kind: string; summary: string }[];
  const hook = arcs.find((a) => a.kind === "opening_hook");
  const logline = arcs.find((a) => a.kind === "logline");
  const contract = genreContract(projectId, db);
  const protagonistName = getProtagonistName(projectId, db);
  // 总纲已经排过伏笔的话，前三章该埋/该收的 key 必须沿用，否则章纲对齐会一直报「计划里没有」
  const fsPlan = db
    .prepare(
      `SELECT key, plant_chapter, due_chapter FROM foreshadow
        WHERE project_id = ? AND (plant_chapter <= 3 OR (due_chapter IS NOT NULL AND due_chapter <= 3))
        ORDER BY plant_chapter LIMIT 30`,
    )
    .all(projectId) as { key: string; plant_chapter: number; due_chapter: number | null }[];

  // 写作知识库：开篇阶段取开篇钩子、前三章节奏相关方法论
  const craftText = await renderCraftForProject(
    projectId,
    "opening.plan",
    [project.genre, logline?.summary ?? "", hook?.summary ?? ""].filter(Boolean).join(" "),
    db,
    700,
  );

  // 只保留铁律与上下文；输出格式由每次调用自己拼（现在是一章一次，格式不同）
  const rules = [
    "你是资深网文主编，熟悉不同频道与题材的开篇节奏。你的任务是把这本书的前三章拆成可以直接照着写的节拍表。",
    "",
    "【铁律】",
    "1. 只输出 JSON，不要解释、不要 markdown。",
    "2. 第 1 章：前 100 字必须是异常或强冲突；章末让金手指露头但不解释原理。",
    "3. 第 2 章：主角用刚得到的东西解决一个小问题，拿到具体好处（钱/名额/面子/救人），并让至少一个配角当场改变态度。",
    "4. 第 3 章：出现一个有名字、有身份、有资源的对手，且他已经注意到主角；主角明确下一步要干什么。",
    "5. 三章断章类型必须两两不同。",
    "6. 每章 3–6 个拍，每拍必须有 mustHit（写作时必须兑现的具体动作或信息）。",
    "7. 不得新增与设定冲突的势力、地名、人物。",
    "8. 必须遵守【题材契约】：开篇节拍不能把题材改成别的类型。",
    "9. 如果给了「主角姓名」，所有拍表、cast、mustHit 必须原样使用该姓名，不得改名或另起称呼。",
    "10. 如果给了【开篇三章伏笔计划】，foreshadowOps.key 必须原样照抄，该章要埋的写 plant、该章到期的写 payoff；不要换措辞、不要另起同名伏笔。",
    "",
    renderStageSkills("opening.plan"),
    ...(craftText ? ["", craftText] : []),
  ].join("\n");

  const profileLines = chars.map((c) => {
    let prof: Record<string, unknown> = {};
    try {
      prof = JSON.parse(c.profile_json) as Record<string, unknown>;
    } catch {
      prof = {};
    }
    return `- ${c.name}（${c.role}）：${String(prof.want ?? "")}｜缺陷：${String(prof.flaw ?? "")}｜声线：${String(prof.voice ?? "")}`;
  });

  const user = [
    `书名：${project.title}`,
    `频道/题材：${project.channel} · ${project.genre}`,
    protagonistName ? `主角姓名（必须原样使用，不得改名）：${protagonistName}` : "",
    `一句话：${logline?.summary ?? ""}`,
    hook ? `开篇构想：${hook.summary}` : "",
    "",
    contract,
    "",
    "【世界硬约束（不得违背）】",
    project.world_digest ?? "（未生成）",
    "",
    gf ? `【金手指】${gf.name}：${gf.summary}\n规则：${gf.rules_json}` : "",
    fsPlan.length
      ? [
          "【开篇三章伏笔计划 · foreshadowOps.key 必须原样照抄】",
          ...fsPlan.map(
            (f) =>
              `- 「${f.key}」：第 ${f.plant_chapter} 章埋${f.due_chapter ? `，第 ${f.due_chapter} 章回收` : ""}`,
          ),
        ].join("\n")
      : "",
    "",
    "【人物】",
    profileLines.join("\n"),
    "",
    `目标单章字数约 ${project.chapter_words} 字。`,
  ]
    .filter(Boolean)
    .join("\n");

  return { rules, user, chapterWords: project.chapter_words || 2300 };
}

export interface PlanState {
  planId: string | null;
  status: string;
  revision: number;
  contract: OpeningContract | null;
  chapters: {
    chapterIdx: number;
    hookType: string;
    hookText: string;
    beats: OpeningBeats["chapters"][number]["beats"];
  }[];
  validation: ValidationIssue[];
  canConfirm: boolean;
}

export function getPlan(projectId: string, db: Db = ensureMigrated()): PlanState {
  const row = db
    .prepare(
      `SELECT id, revision, status, contract_json, hook_chain_json, validation_json FROM opening_plan
        WHERE project_id = ? AND status != 'superseded' ORDER BY revision DESC LIMIT 1`,
    )
    .get(projectId) as unknown as
    | {
        id: string;
        revision: number;
        status: string;
        contract_json: string;
        hook_chain_json: string | null;
        validation_json: string | null;
      }
    | undefined;

  if (!row) {
    return {
      planId: null,
      status: "empty",
      revision: 0,
      contract: null,
      chapters: [],
      validation: [],
      canConfirm: false,
    };
  }

  const beats = db
    .prepare(
      `SELECT chapter_idx, ord, beat_type, goal, conflict, info_gain, emotion, word_budget,
              cast_json, foreshadow_ops_json, must_hit_json
         FROM opening_beat WHERE plan_id = ? ORDER BY chapter_idx, ord`,
    )
    .all(row.id) as unknown as {
    chapter_idx: number;
    beat_type: string;
    goal: string;
    conflict: string | null;
    info_gain: string | null;
    emotion: string | null;
    word_budget: number;
    cast_json: string | null;
    foreshadow_ops_json: string | null;
    must_hit_json: string;
  }[];

  // 断章信息存在 hook_chain_json 里（三章各一条），不重复存到每个拍上
  const hookChain = row.hook_chain_json
    ? (JSON.parse(row.hook_chain_json) as { idx: number; hookType: string; hookText: string }[])
    : [];
  const hookOf = (idx: number) => hookChain.find((h) => h.idx === idx);

  const chapters = [1, 2, 3].map((idx) => {
    const list = beats.filter((b) => b.chapter_idx === idx);
    return {
      chapterIdx: idx,
      hookType: hookOf(idx)?.hookType ?? "",
      hookText: hookOf(idx)?.hookText ?? "",
      beats: list.map((b) => ({
        beatType: b.beat_type as OpeningBeats["chapters"][number]["beats"][number]["beatType"],
        goal: b.goal,
        conflict: b.conflict ?? "",
        emotion: b.emotion ?? undefined,
        wordBudget: b.word_budget,
        cast: safeArr(b.cast_json) as string[],
        foreshadowOps: safeArr(b.foreshadow_ops_json) as { key: string; action: "plant" | "advance" | "payoff" }[],
        mustHit: safeArr(b.must_hit_json) as string[],
      })),
    };
  });

  const validation = row.validation_json ? (JSON.parse(row.validation_json) as ValidationIssue[]) : [];
  return {
    planId: row.id,
    status: row.status,
    revision: row.revision,
    contract: JSON.parse(row.contract_json) as OpeningContract,
    chapters,
    validation,
    canConfirm: row.status === "draft" && !validation.some((v) => v.level === "error"),
  };
}

function safeArr(s: string | null): unknown[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export async function generatePlan(projectId: string, db: Db = ensureMigrated()): Promise<PlanState> {
  const cfg = requireLlm(db);

  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");
  if (project.phase === "setup") throw new Error("立项还没确认，无法生成开篇方案");

  const ctx = await buildPrompt(projectId, db);
  const logUsage = (stage: string) => (u: { model: string; promptTokens: number; completionTokens: number; latencyMs: number }) => {
    db.prepare(
      `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
       VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
    ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
  };

  // 4 次小调用：契约/断章 1 次 + 每章拍表各 1 次。
  // 一次性让小模型吐完整的 3 章 × 3–6 拍嵌套 JSON，必有字段缺失。
  const contractPart = await callJson({
    cfg,
    system: [
      ctx.rules,
      "",
      "【本轮任务】只输出开篇契约和 3 章断章设计，不要写任何拍表。",
      `输出格式：{"contract":{"coreConflict":"核心冲突一句话","gfReveal":{"chapter":1,"mode":"怎么显现","firstEffect":"第一次用出来什么效果","cost":"付出什么代价"},"firstPayoff":{"chapter":2,"type":"小胜类型"},"stakes":"输了会失去什么","protagonistDecision":"主角前 3 章做的关键主动决定","forbidden":["开篇禁止出现的东西"]},"hooks":[{"chapterIdx":1,"hookType":"${HOOK_TYPES.join("|")}","hookText":"章末那一句"},...共3条]}`,
    ].join("\n"),
    user: ctx.user,
    schema: contractCallSchema,
    stage: "opening.contract",
    maxTokens: 2048,
    repairs: 2,
    onUsage: logUsage("opening.contract"),
  });

  // 小模型偶尔整段漏掉 hooks；按三章分工补默认值，不让整个方案失败
  type HookDef = { chapterIdx: number; hookType: (typeof HOOK_TYPES)[number]; hookText: string };
  const hookMap = new Map<number, HookDef>();
  for (const h of contractPart.value.hooks ?? []) {
    if (!hookMap.has(h.chapterIdx)) hookMap.set(h.chapterIdx, h);
  }
  const fallbackHooks = [
    "账簿空白页浮出一行血字：他三日后死于剑下",
    "门被推开，来人手里拿着那本账簿",
    "对方说出一个只有主角和账簿知道的名字",
  ];
  const hooks = [1, 2, 3].map((i) => {
    const hit = hookMap.get(i);
    if (hit) return hit;
    const type = HOOK_TYPES.find((h) => !hookMap.has(i) && h !== hookMap.get(1)?.hookType) ?? HOOK_TYPES[i - 1];
    return { chapterIdx: i, hookType: type, hookText: fallbackHooks[i - 1] };
  });

  const chapters: OpeningBeats["chapters"] = [];
  for (const idx of [1, 2, 3] as const) {
    const hook = hooks.find((h) => h.chapterIdx === idx);
    const focus =
      idx === 1
        ? "第 1 章：前 100 字必须进冲突；金手指露头但不解释原理；章末按下面的断章设计收。"
        : idx === 2
          ? "第 2 章：用刚得到的东西解决一个小问题，拿到具体好处，至少一个配角当场改变态度；必须包含一个 payoff 拍。"
          : "第 3 章：出现有名字、有身份、有资源的对手，且他已注意到主角；主角明确下一步要干什么。";

    const part = await callJson({
      cfg,
      system: [
        ctx.rules,
        "",
        `【本轮任务】只输出第 ${idx} 章的拍表，3–6 拍，不要输出契约、不要输出其它章。`,
        focus,
        `章末断章方式：${hook?.hookType ?? "自定"} —— ${hook?.hookText ?? "自定"}`,
        "",
        '输出格式：{"beats":[{"beatType":"hook|setup|turn|payoff|cliff|reveal","goal":"这一拍要达成什么","conflict":"阻力是什么","emotion":"读者情绪","wordBudget":600,"cast":["人物名"],"foreshadowOps":[{"key":"线索","action":"plant|advance|payoff"}],"mustHit":["必须兑现的具体动作或信息"]}]}',
      ].join("\n"),
      user: ctx.user,
      schema: chapterBeatsSchema,
      stage: `opening.beats.${idx}`,
      maxTokens: 2048,
      onUsage: logUsage(`opening.beats.${idx}`),
    });

    chapters.push({
      chapterIdx: idx,
      hookType: hook?.hookType ?? HOOK_TYPES[idx - 1],
      hookText: hook?.hookText ?? "",
      beats: part.value.beats as OpeningBeats["chapters"][number]["beats"],
    });
  }

  // 断章类型重复时只改"标签"，不动断章文本，避免因此卡住确认关
  const used = new Set<string>();
  for (const ch of chapters) {
    if (used.has(ch.hookType)) {
      const alt = HOOK_TYPES.find((h) => !used.has(h));
      if (alt) ch.hookType = alt;
    }
    used.add(ch.hookType);
  }

  const budget = ctx.chapterWords;
  const value: z.infer<typeof planResponseSchema> = {
    contract: { ...contractPart.value.contract, wordBudget: [budget, budget, budget] },
    beats: { chapters },
  };

  const issues = validatePlan(value);
  const t = now();
  const planId = ulid();

  tx(db, () => {
    db.prepare(`UPDATE opening_plan SET status = 'superseded', updated_at = ? WHERE project_id = ? AND status = 'confirmed'`).run(t, projectId);
    db.prepare(`DELETE FROM opening_plan WHERE project_id = ? AND status = 'draft'`).run(projectId);

    db.prepare(
      `INSERT INTO opening_plan (id, project_id, revision, status, contract_json, hook_chain_json, validation_json, created_at, updated_at)
       VALUES (?, ?, 1, 'draft', ?, ?, ?, ?, ?)`,
    ).run(
      planId,
      projectId,
      JSON.stringify(value.contract),
      JSON.stringify(value.beats.chapters.map((c) => ({ idx: c.chapterIdx, hookType: c.hookType, hookText: c.hookText }))),
      JSON.stringify(issues),
      t,
      t,
    );

    const ins = db.prepare(
      `INSERT INTO opening_beat
        (id, plan_id, project_id, chapter_idx, ord, beat_type, goal, conflict, info_gain, emotion,
         word_budget, cast_json, foreshadow_ops_json, must_hit_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of value.beats.chapters) {
      c.beats.forEach((b, i) => {
        ins.run(
          ulid(),
          planId,
          projectId,
          c.chapterIdx,
          i + 1,
          b.beatType,
          b.goal,
          b.conflict,
          null,
          b.emotion ?? null,
          b.wordBudget,
          JSON.stringify(b.cast ?? []),
          JSON.stringify(b.foreshadowOps ?? []),
          JSON.stringify(b.mustHit ?? []),
        );
      });
    }
  });

  return getPlan(projectId, db);
}

/**
 * 确认关：一个事务里做三件事
 *   1. 置 confirmed（旧的 superseded）
 *   2. 为 1–3 章预插章纲占位行（source=opening / status=pending_text）
 *   3. 写 stage_state
 * 这样"章纲与正文 1:1"从这一刻就有骨架，不需要等正文写完再补。
 */
export function confirmPlan(projectId: string, db: Db = ensureMigrated()): PlanState {
  const plan = getPlan(projectId, db);
  if (!plan.planId) throw new Error("还没有开篇方案");
  if (plan.status === "confirmed") return plan;
  const errors = plan.validation.filter((v) => v.level === "error");
  if (errors.length) throw new Error(`方案有 ${errors.length} 处必须修：${errors.map((e) => e.message).join("；")}`);

  const t = now();
  tx(db, () => {
    db.prepare(`UPDATE opening_plan SET status = 'confirmed', confirmed_at = ?, updated_at = ? WHERE id = ?`).run(
      t,
      t,
      plan.planId,
    );

    for (const ch of plan.chapters) {
      const goal = ch.beats.map((b) => b.goal).join("；").slice(0, 120);
      const mustHit = ch.beats.flatMap((b) => b.mustHit).slice(0, 8);
      const payload = {
        scenes: ch.beats.map((b) => ({ beat: b.beatType, goal: b.goal, conflict: b.conflict, budget: b.wordBudget })),
        cast: [...new Set(ch.beats.flatMap((b) => b.cast))],
        ops: ch.beats.flatMap((b) => b.foreshadowOps ?? []),
      };
      db.prepare(
        `INSERT INTO outline_chapter
          (id, project_id, chapter_idx, volume_idx, source, status, goal, scenes_json, cast_json,
           conflict, info_gain, hook_type, hook_text, foreshadow_ops_json, must_hit_json,
           word_budget, chapter_id, from_beat_id, edited_by, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'opening', 'pending_text', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, 'ai', ?, ?)
         ON CONFLICT(project_id, chapter_idx) DO UPDATE SET
           source = 'opening',
           status = 'pending_text',
           goal = excluded.goal,
           scenes_json = excluded.scenes_json,
           cast_json = excluded.cast_json,
           hook_type = excluded.hook_type,
           hook_text = excluded.hook_text,
           foreshadow_ops_json = excluded.foreshadow_ops_json,
           must_hit_json = excluded.must_hit_json,
           word_budget = excluded.word_budget,
           updated_at = excluded.updated_at`,
      ).run(
        ulid(),
        projectId,
        ch.chapterIdx,
        goal,
        JSON.stringify(payload.scenes),
        JSON.stringify(payload.cast),
        ch.beats[0]?.conflict ?? "",
        ch.hookType,
        ch.hookText,
        JSON.stringify(payload.ops),
        JSON.stringify(mustHit),
        plan.contract?.wordBudget[ch.chapterIdx - 1] ?? 2400,
        t,
        t,
      );
    }

    // 开篇方案里模型自己起的伏笔 key 也登记进计划表，避免章纲对齐时报「计划里没有」
    registerOutlineForeshadows(projectId, db);

    db.prepare(
      `INSERT INTO project_stage_state (project_id, stage, scope_key, status, confirmed_at, last_run_at, updated_at)
       VALUES (?, 'opening.plan', '', 'done', ?, ?, ?)
       ON CONFLICT(project_id, stage, scope_key) DO UPDATE SET status='done', confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`,
    ).run(projectId, t, t, t);
  });

  return getPlan(projectId, db);
}
