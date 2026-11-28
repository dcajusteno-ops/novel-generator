import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chat } from "../llm/client.ts";
import { renderStageSkills } from "../skills/loader.ts";
import { renderCraftForProject } from "../craft/retrieval.ts";
import { computeMetrics, type Metrics } from "../quality/metrics.ts";
import { evaluateGates, judge } from "../quality/gates.ts";
import { buildGateContext } from "../quality/context.ts";
import { policyOf, type CommercialIntensity } from "../skills/merge.ts";
import { cleanChapterText } from "./write.ts";

export interface DeslopResult {
  changed: boolean;
  attempts: number;
  before: { aiTotal: number; avgSentLen: number; dialogRatio: number; cjk: number };
  after: { aiTotal: number; avgSentLen: number; dialogRatio: number; cjk: number };
  /** 三项指标是否同时朝好的方向动 */
  improved: boolean;
  text: string;
  reason?: string;
}

/** 三项指标同时改善才算成功——只降一项说明在硬塞词 */
export function judgeDeslop(
  before: Metrics,
  after: Metrics,
  wordRange: [number, number] = [0, Number.POSITIVE_INFINITY],
): { improved: boolean; reason?: string } {
  const aiDown = after.aiTotal <= before.aiTotal;
  const sentDown = after.avgSentLen <= before.avgSentLen + 1;
  const dialogUp = after.dialogRatio >= before.dialogRatio - 0.02;
  const lenKept = Math.abs(after.cjk - before.cjk) / Math.max(1, before.cjk) <= 0.15;
  // 对话占比是硬门禁：改写不能把它推出 30%–55%（实测小模型会靠狂加对话来去 AI 味）
  const dialogInRange = after.dialogRatio >= 0.3 && after.dialogRatio <= 0.55;
  // 字数也是硬门禁：不能把 2001 字改到 1824 字，否则「去 AI 味」反而制造字数不合格
  const wordsInRange = after.cjk >= wordRange[0] && after.cjk <= wordRange[1];

  if (!lenKept) return { improved: false, reason: `字数变化超过 15%（${before.cjk} → ${after.cjk}），疑似删改内容` };
  if (!wordsInRange)
    return {
      improved: false,
      reason: `字数 ${after.cjk} 超出 ${wordRange[0]}–${wordRange[1]}`,
    };
  if (!dialogInRange)
    return {
      improved: false,
      reason: `对话占比超出 30%–55%（${(before.dialogRatio * 100).toFixed(0)}% → ${(after.dialogRatio * 100).toFixed(0)}%）`,
    };
  if (after.aiTotal < before.aiTotal && sentDown && dialogUp) return { improved: true };
  if (after.aiTotal < 8 && sentDown && dialogUp) return { improved: true };
  if (!aiDown) return { improved: false, reason: `AI 味没降（${before.aiTotal} → ${after.aiTotal}）` };
  if (!dialogUp) return { improved: false, reason: `对话占比下降（${(before.dialogRatio * 100).toFixed(0)}% → ${(after.dialogRatio * 100).toFixed(0)}%）` };
  return { improved: false, reason: "指标没有同时改善，可能只是在替换词" };
}

function diagnose(m: Metrics): string {
  const bits: string[] = [];
  if (m.aiHits.length) bits.push(`AI 味命中：${m.aiHits.slice(0, 8).map((h) => `${h.word}×${h.count}`).join("、")}`);
  if (m.explainHard > 0) bits.push(`解释腔（硬）${m.explainHard} 处`);
  if (m.explainSoft > 0) bits.push(`因果连词 ${m.explainSoft} 处（只提示，不必强改）`);
  if (m.longParagraphs.length) bits.push(`超长段：第 ${m.longParagraphs.slice(0, 5).join("、")} 段`);
  if (m.avgSentLen > 24) bits.push(`平均句长 ${m.avgSentLen} 字，偏长`);
  if (m.dialogRatio < 0.3) bits.push(`对话占比 ${(m.dialogRatio * 100).toFixed(0)}%，偏低`);
  if (m.tailSignals.length === 0) bits.push("章末没有断章信号");
  return bits.join("\n");
}

/**
 * 润色用的系统提示：技能小节 + 写作知识库（导出便于测试「知识库是否真的拼进了提示」）。
 * 只做字符串拼接，不碰模型。
 */
export function deslopSystemPrompt(skills: string, craft = ""): string {
  return [
  "你是这部小说的润色编辑。你的任务是把 AI 味洗掉，但**不能改变任何情节、信息与人物设定**。",
    "",
    "【必须保留】",
    "1. 所有事件、因果、对话内容、专有名词一字不改。",
    "2. 人物口癖与说话方式（那是辨识度，不是 AI 味）。",
    "3. 用户手写的句子，除非明显是 AI 腔，默认原样保留。",
    "4. 章末最后一句的悬念必须还在。",
    "5. 对话占比按用户消息里的指令处理：已在 30%–55% 内就禁止新增对话；偏低才补，且不要超过 55%。",
    "6. 段落数只能小幅变化（±10%）；不得靠删叙述段、合并段来改变对话占比。",
    "7. 改写后字数必须落在用户消息给出的区间内；只能删词句，不能删情节段落。",
    "",
    "【改写流程 · 四遍】",
    "1. 删副词：缓缓/淡淡/微微/仿佛/一丝/不禁 这类，先删，再看要不要补动作。",
    "2. 拆长句：超过 40 字的句子拆成两句。",
    "3. 删解释：把「因为…所以…」「这意味着」改成动作或对话。",
    "4. 加具体：每 500 字补一个只有这个世界才有的具体细节（物件、声音、气味、习惯动作）。",
    "",
    "【输出】只输出改写后的正文，不要任何说明、不要标题。",
    "",
    skills,
    ...(craft ? ["", craft] : []),
  ].join("\n");
}

/**
 * 去 AI 味：按技能里的四遍流程改写（删副词 → 拆长句 → 删解释 → 加具体）。
 * 最多两轮；改完必须复跑指标，三项同时改善才落库。
 */
export async function deslopChapter(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  opts: { force?: boolean } = {},
): Promise<DeslopResult> {
  const cfg = requireLlm(db);
  const style = db
    .prepare(`SELECT commercial_intensity FROM style_profile WHERE project_id = ?`)
    .get(projectId) as unknown as { commercial_intensity: string } | undefined;
  const [minWords, maxWords] = policyOf((style?.commercial_intensity ?? "strong") as CommercialIntensity).words;
  const tol = Math.max(50, Math.round((maxWords - minWords) * 0.05));
  const wordRange: [number, number] = [minWords - tol, maxWords + tol];

  const ch = db
    .prepare(`SELECT id, content, current_version, status FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as
    | { id: string; content: string; current_version: number; status: string }
    | undefined;
  if (!ch?.content) throw new Error("本章还没有正文");

  const before = computeMetrics(ch.content);
  if (before.aiTotal < 8 && !opts.force) {
    return {
      changed: false,
      attempts: 0,
      before: snap(before),
      after: snap(before),
      improved: true,
      text: ch.content,
      reason: `AI 味只有 ${before.aiTotal} 处，不需要改写（可强制）`,
    };
  }

  const skills = renderStageSkills("chapter.deslop");
  const goal =
    (db.prepare(`SELECT goal FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`).get(projectId, chapterIdx) as
      | { goal: string }
      | undefined)?.goal ?? "";
  // 写作知识库：把「去 AI 味」相关的方法论一起给润色模型（预算 600 字）
  const craft = await renderCraftForProject(
    projectId,
    "chapter.deslop",
    [goal, "去 AI 味 口语 具体 细节 删解释"].filter(Boolean).join(" "),
    db,
    600,
  );
  let current = ch.content;
  let attempts = 0;
  let lastReason = "";

  for (let round = 1; round <= 2; round++) {
    attempts = round;
    const m = computeMetrics(current);
    const pct = (m.dialogRatio * 100).toFixed(0);
    const paraRule = `原文 ${m.paraCount} 段（其中对话段 ${m.dialogParagraphs} 段）。改写后总段数不得少于 ${Math.floor(
      m.paraCount * 0.9,
    )} 段，对话段不得超过 ${Math.ceil(m.dialogParagraphs * 1.05)} 段。`;
    const dialogDirective =
      m.dialogRatio > 0.55
        ? `当前对话占比 ${pct}%，偏高：把一部分对话改成动作或叙述，压到 55% 以下。${paraRule}`
        : m.dialogRatio < 0.3
          ? `当前对话占比 ${pct}%，偏低：可以适当补对话，但不要超过 55%。${paraRule}`
          : `当前对话占比 ${pct}%，已在 30%–55% 内：禁止新增任何对话，只改写叙述句；原文对话原样保留。${paraRule}`;
    const res = await chat(cfg, {
      messages: [
        {
          role: "system",
          content: deslopSystemPrompt(skills, craft),
        },
        {
          role: "user",
          content: [
            `字数必须保持在 ${wordRange[0]}–${wordRange[1]} 字之间（当前 ${m.cjk} 字）。`,
            dialogDirective,
            "",
            "本章体检发现这些问题：",
            diagnose(m),
            "",
            "需要改写的正文：",
            current,
          ].join("\n"),
        },
      ],
      temperature: 0.55,
      maxTokens: 8192,
      timeoutMs: 600_000,
      stage: `chapter.deslop.${chapterIdx}`,
      onUsage: (u) => {
        db.prepare(
          `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
           VALUES (?, ?, ?, ?, 'text', ?, ?, ?, 1, ?)`,
        ).run(ulid(), projectId, `chapter.deslop.${chapterIdx}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
      },
    });

    const candidate = cleanChapterText(res.text, projectId);
    const after = computeMetrics(candidate);
    const j = judgeDeslop(before, after, wordRange);

    if (j.improved) {
      const t = now();
      const version = ch.current_version + 1;
      // 改写后必须跑完整 12 条门禁，不能只记一个「AI 味达标」就算过
      const gateResults = evaluateGates(after, buildGateContext(projectId, chapterIdx, db, { text: candidate }));
      const gateVerdict = judge(gateResults);
      db.prepare(
        `UPDATE chapter SET content = ?, word_count = ?, current_version = ?, status = 'deslopped', updated_at = ? WHERE id = ?`,
      ).run(candidate, after.cjk, version, t, ch.id);
      db.prepare(
        `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, 'deslop', ?, ?)`,
      ).run(
        ulid(),
        ch.id,
        version,
        candidate,
        after.cjk,
        `AI味 ${before.aiTotal}→${after.aiTotal}｜句长 ${before.avgSentLen}→${after.avgSentLen}｜对话 ${(before.dialogRatio * 100).toFixed(0)}%→${(after.dialogRatio * 100).toFixed(0)}%`,
        t,
      );
      db.prepare(
        `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'post_deslop', ?)`,
      ).run(
        ulid(),
        projectId,
        ch.id,
        version,
        JSON.stringify({
          cjk: after.cjk,
          paraCount: after.paraCount,
          dialogRatio: after.dialogRatio,
          dialogCharRatio: after.dialogCharRatio,
          avgSentLen: after.avgSentLen,
          aiTotal: after.aiTotal,
          aiHits: after.aiHits.slice(0, 10),
          explainHard: after.explainHard,
          longParagraphs: after.longParagraphs,
          tailSignals: after.tailSignals,
        }),
        JSON.stringify(gateResults),
        gateVerdict.verdict,
        t,
      );

      return {
        changed: true,
        attempts,
        before: snap(before),
        after: snap(after),
        improved: true,
        text: candidate,
      };
    }

    lastReason = j.reason ?? "未改善";
    current = candidate;
  }

  return {
    changed: false,
    attempts,
    before: snap(before),
    after: snap(computeMetrics(current)),
    improved: false,
    text: current,
    reason: `改写 ${attempts} 轮仍未同时改善：${lastReason}`,
  };
}

function snap(m: Metrics) {
  return { aiTotal: m.aiTotal, avgSentLen: m.avgSentLen, dialogRatio: m.dialogRatio, cjk: m.cjk };
}
