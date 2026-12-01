import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chat } from "../llm/client.ts";
import { computeMetrics, countCjk } from "../quality/metrics.ts";
import { evaluateGates, judge, type GateResult } from "../quality/gates.ts";
import { buildGateContext } from "../quality/context.ts";
import { cleanChapterText } from "./write.ts";
import { resolveChapterBudget } from "./budget.ts";
import { pruneChapterVersions } from "./versions.ts";

export interface ReviseOptions {
  /** 用户补充的修改要求 */
  instruction?: string;
  /** 只修这些门禁 key；为空则修全部失败项 */
  gateKeys?: string[];
  /** 停止信号：中断时不会保存半截修订 */
  signal?: AbortSignal;
  /** 创造性程度；检测修复传低值，尽量少改原文 */
  temperature?: number;
}

export interface ReviseResult {
  wordCount: number;
  beforeWordCount: number;
  verdict: "pass" | "warn" | "fail";
  summary: string;
  gates: GateResult[];
  fixed: number;
}

/**
 * 按质量建议修订正文：
 * 只把失败的门禁项回喂模型，要求保持剧情走向，改完存为新版本。
 */
export async function reviseChapter(
  projectId: string,
  chapterIdx: number,
  opts: ReviseOptions = {},
  db: Db = ensureMigrated(),
): Promise<ReviseResult> {
  const row = db
    .prepare(`SELECT id, content, word_count FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as
    | { id: string; content: string; word_count: number }
    | undefined;
  if (!row?.content?.trim()) throw new Error("这一章还没有正文，先生成或粘贴正文再修");

  const budget = resolveChapterBudget(projectId, chapterIdx, db);
  const targetWords = budget.target;

  const metrics = computeMetrics(row.content);
  const gateCtx = buildGateContext(projectId, chapterIdx, db);
  const allGates = evaluateGates(metrics, gateCtx);
  const failed = allGates.filter((g) => g.status === "fail");
  const selected = opts.gateKeys?.length ? failed.filter((g) => opts.gateKeys!.includes(g.key)) : failed;
  if (selected.length === 0 && !opts.instruction?.trim()) {
    throw new Error("当前没有失败项，无需按建议修改");
  }

  const cfg = requireLlm(db);
  const problems = selected.map((g) => `- ${g.name}：当前 ${g.value}；要求 ${g.expected}${g.detail ? `（${g.detail}）` : ""}`);

  const system = [
    "你是这本书的修订编辑，不是重写作者。",
    "你的任务：只修掉用户列出的问题，故事走向、人物关系、本章目标与断章必须保持不变。",
    "必须输出完整修订后的正文，不要标题、不要「第 X 章」、不要任何解释或总结。",
    "不要新增未登记的核心设定或人物；不要改变叙述视角。",
  ].join("\n");

  const user = [
    `本章目标 ${targetWords} 字（允许 ${budget.softMin}–${budget.softMax} 字），原文 ${row.word_count || countCjk(row.content)} 字。修订以修问题为主，篇幅保持原文的 85%–110%，整章不要超过 ${budget.softMax} 字；不要为了凑字数扩写，也不要删掉与问题无关的情节。`,
    "",
    "【必须修掉的问题】",
    problems.length ? problems.join("\n") : "（无门禁失败项，按用户要求修改）",
    opts.instruction?.trim() ? `\n【用户额外要求】\n${opts.instruction.trim()}` : "",
    "",
    "【原文】",
    row.content,
    "",
    "请直接输出修订后的完整正文。",
  ]
    .filter(Boolean)
    .join("\n");

  const callRevise = async (extraNote: string) => {
    const res = await chat(cfg, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: extraNote ? `${user}\n\n【字数反馈】${extraNote}` : user },
      ],
      temperature: opts.temperature ?? 0.6,
      maxTokens: 8192,
      timeoutMs: 600_000,
      stage: `chapter.revise.${chapterIdx}`,
      signal: opts.signal,
      onUsage: (u) => {
        db.prepare(
          `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
           VALUES (?, ?, ?, ?, 'text', ?, ?, ?, 1, ?)`,
        ).run(ulid(), projectId, `chapter.revise.${chapterIdx}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
      },
    });
    return cleanChapterText(res.text, projectId);
  };

  const beforeCjk = row.word_count || countCjk(row.content);
  const hardCap = Math.round(Math.min(Math.max(beforeCjk * 1.2, targetWords * 1.35), budget.hardMax));

  let cleaned = await callRevise("");
  let cjk = countCjk(cleaned);
  if (cjk > hardCap) {
    if (opts.signal?.aborted) throw new Error("已停止");
    // 修订膨胀一次：明确告诉模型压回去，仍超标则保留并交给字数上限门禁
    cleaned = await callRevise(
      `上次修订后 ${cjk} 字，超过允许的 ${hardCap} 字。请在保留剧情的前提下删除重复表述与扩写，压到 ${Math.min(Math.round(beforeCjk * 1.1), budget.softMax)} 字以内。`,
    );
    cjk = countCjk(cleaned);
  }
  if (cjk < 300) throw new Error("模型返回的内容过短，未保存；请重试或换模型");

  const newMetrics = computeMetrics(cleaned);
  // 重算门禁时必须拿「改完的正文」去拼上下文：gateCtx 是修订前算的，
  // 里面 text 还是旧正文，规则冲突/专名/复读这些读正文的门禁会拿错版本打分。
  const newGates = evaluateGates(newMetrics, buildGateContext(projectId, chapterIdx, db, { text: cleaned }));
  const verdict = judge(newGates);
  const status = verdict.verdict === "fail" ? "needs_review" : "generated";
  const version =
    ((db.prepare(`SELECT max(version) AS v FROM chapter_version WHERE chapter_id = ?`).get(row.id) as unknown as {
      v: number | null;
    })?.v ?? 0) + 1;
  const t = now();

  db.prepare(
    `UPDATE chapter SET content = ?, word_count = ?, status = ?, current_version = ?,
            quality_json = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    cleaned,
    cjk,
    status,
    version,
    JSON.stringify({ verdict: verdict.verdict, errors: verdict.errors.length, warns: verdict.warns.length }),
    t,
    row.id,
  );

  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
  ).run(ulid(), row.id, version, cleaned, cjk, "按质量建议修改", t);
  try {
    pruneChapterVersions(projectId, chapterIdx, db);
  } catch {
    /* 版本清理失败不影响正文 */
  }

  db.prepare(
    `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'manual', ?)`,
  ).run(
    ulid(),
    projectId,
    row.id,
    version,
    JSON.stringify({
      cjk: newMetrics.cjk,
      paraCount: newMetrics.paraCount,
      dialogRatio: newMetrics.dialogRatio,
      dialogCharRatio: newMetrics.dialogCharRatio,
      avgSentLen: newMetrics.avgSentLen,
      aiTotal: newMetrics.aiTotal,
      aiHits: newMetrics.aiHits.slice(0, 10),
      longParagraphs: newMetrics.longParagraphs,
      tailSignals: newMetrics.tailSignals,
    }),
    JSON.stringify(newGates),
    verdict.verdict,
    t,
  );

  return {
    wordCount: cjk,
    beforeWordCount: metrics.cjk,
    verdict: verdict.verdict,
    summary: `${cjk} 字 · 修掉 ${selected.length} 项问题 · 仍失败 ${verdict.errors.length + verdict.warns.length} 项`,
    gates: newGates,
    fixed: selected.length,
  };
}
