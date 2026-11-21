import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chat, chatStream, type ChatMessage } from "../llm/client.ts";
import { computeMetrics, countCjk } from "../quality/metrics.ts";
import { evaluateGates, judge } from "../quality/gates.ts";
import { verifyContinuity } from "../continuity/verify.ts";
import { indexDoc } from "../db/fts.ts";
import { buildGateContext } from "../quality/context.ts";
import { buildChapterContext } from "../context/chapterContext.ts";
import { policyOf, type CommercialIntensity } from "../skills/merge.ts";
import type { GateResult } from "../quality/gates.ts";

export interface WriteOptions {
  projectId: string;
  chapterIdx: number;
  onDelta?: (delta: string, full: string) => void;
  signal?: AbortSignal;
  /** 用更便宜的正文模型 */
  useWriterModel?: boolean;
}

export interface WriteResult {
  chapterId: string;
  chapterIdx: number;
  wordCount: number;
  status: "generated" | "needs_review";
  verdict: "pass" | "warn" | "fail";
  gates: GateResult[];
  summary: string;
  cjk: number;
  dialogRatio: number;
  aiTotal: number;
}

/** 去掉模型偶尔自带的标题行与"本章完" */
export function cleanChapterText(raw: string): string {
  let t = raw.replace(/\r\n/g, "\n").trim();
  t = t.replace(/^```[a-z]*\n?/i, "").replace(/```$/g, "").trim();
  const lines = t.split("\n");
  while (lines.length > 0) {
    const first = lines[0].trim();
    if (/^#+\s/.test(first) || /^第\s*[0-9一二三四五六七八九十百千]+\s*章/.test(first)) {
      lines.shift();
      continue;
    }
    break;
  }
  t = lines.join("\n").trim();
  t = t.replace(/[（(]\s*本章完\s*[）)]\s*$/g, "").trim();
  return t;
}

function ensureChapterRow(projectId: string, chapterIdx: number, db: Db): { id: string } {
  const hit = db
    .prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { id: string } | undefined;
  if (hit) return hit;

  const oc = db
    .prepare(`SELECT goal FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { goal: string } | undefined;
  const id = ulid();
  const t = now();
  db.prepare(
    `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', 0, 'draft', 'gen', 1, ?, ?)`,
  ).run(id, projectId, chapterIdx, oc?.goal?.slice(0, 20) ?? "", t, t);
  return { id };
}

/**
 * 写一章：流式生成 → 攒批落库 → 体检 → 存版本。
 * 中断时保留已写内容为 draft，用户可以从这里续写，不用重头再来。
 */
export async function writeChapter(opts: WriteOptions, db: Db = ensureMigrated()): Promise<WriteResult> {
  const { projectId, chapterIdx } = opts;
  const cfg = requireLlm(db);

  const ctx = buildChapterContext(projectId, chapterIdx, db);
  const row = ensureChapterRow(projectId, chapterIdx, db);
  const t0 = now();

  db.prepare(`UPDATE chapter SET status = 'streaming', updated_at = ? WHERE id = ?`).run(t0, row.id);

  let full = "";
  let lastFlush = 0;
  let aborted = false;

  const logUsage = (u: { model: string; promptTokens: number; completionTokens: number; latencyMs: number }) => {
    db.prepare(
      `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
       VALUES (?, ?, ?, ?, 'stream', ?, ?, ?, 1, ?)`,
    ).run(ulid(), projectId, `chapter.write.${chapterIdx}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
  };
  const initialMessages: ChatMessage[] = [
    { role: "system", content: ctx.system },
    { role: "user", content: ctx.user },
  ];

  try {
    const res = await chatStream(
      cfg,
      {
        messages: initialMessages,
        temperature: 0.9,
        maxTokens: 8192,
        // Kimi 这类推理模型单章可能跑 5 分钟以上；300s 会在中途截断
        timeoutMs: 600_000,
        stage: `chapter.write.${chapterIdx}`,
        useWriterModel: opts.useWriterModel,
        signal: opts.signal,
        onUsage: logUsage,
      },
      (delta, acc) => {
        full = acc;
        opts.onDelta?.(delta, acc);
        // 每 300 字或每 1.5s 落一次，避免中断丢一大段
        if (acc.length - lastFlush >= 300) {
          lastFlush = acc.length;
          try {
            db.prepare(`UPDATE chapter SET content = ?, word_count = ?, updated_at = ? WHERE id = ?`).run(
              acc,
              countCjk(acc),
              now(),
              row.id,
            );
          } catch {
            /* 落库失败不打断生成，最后一次会补上 */
          }
        }
      },
    );
    full = res.text;
  } catch (err) {
    aborted = (err as Error).message?.includes("中断") || (opts.signal?.aborted ?? false);
  }

  // 小模型常在 600–900 字就停；按章预算续写，最多两次，直到接近目标
  const budgetRow = db
    .prepare(`SELECT word_budget FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { word_budget: number } | undefined;
  const projRow = db.prepare(`SELECT chapter_words FROM project WHERE id = ?`).get(projectId) as unknown as
    | { chapter_words: number }
    | undefined;
  const styleRow = db.prepare(`SELECT commercial_intensity FROM style_profile WHERE project_id = ?`).get(projectId) as unknown as
    | { commercial_intensity: string }
    | undefined;
  const [minWords, maxWords] = policyOf((styleRow?.commercial_intensity ?? "strong") as CommercialIntensity).words;
  const target = budgetRow?.word_budget ?? projRow?.chapter_words ?? 2300;
  // 不能停在 72% 就收工：目标 2300 时 72% = 1656，会直接掉到字数门禁下限以下。
  // 至少写到「门禁下限」和「目标 92%」里更接近的那个，且不超过门禁上限。
  const minAccept = Math.min(maxWords, Math.max(minWords, Math.round(target * 0.92)));

  for (let n = 0; n < 2 && !aborted; n++) {
    const curText = cleanChapterText(full);
    const cur = countCjk(curText);
    if (cur >= minAccept) break;

    const dialogLow = computeMetrics(curText).dialogRatio < 0.25;
    const tail = curText.slice(-1200);
    const messages: ChatMessage[] = [
      ...initialMessages,
      { role: "assistant", content: tail },
      {
        role: "user",
        content: `刚才只写了 ${cur} 字，目标约 ${target} 字。请从末尾继续写，至少再写 ${target - cur} 字。不要重复已写内容，不要总结，不要写章节标题，直接续写正文。${
          dialogLow ? "特别注意：目前对话太少，续写时每 500 字至少写 3 段带引号的人物对话，用对话推进冲突。" : ""
        }`,
      },
    ];

    let add = "";
    try {
      const r2 = await chatStream(
        cfg,
        {
          messages,
          temperature: 0.9,
          maxTokens: 8192,
          timeoutMs: 600_000,
          stage: `chapter.continue.${chapterIdx}`,
          useWriterModel: opts.useWriterModel,
          signal: opts.signal,
          onUsage: logUsage,
        },
        (delta, acc) => {
          add = acc;
          opts.onDelta?.(delta, `${full}\n\n${acc}`);
        },
      );
      add = r2.text;
    } catch {
      break;
    }
    if (countCjk(cleanChapterText(add)) < 50) break;
    full = `${full}\n\n${add}`;
  }

  // 续写两轮仍明显不足，或最后一段没有收束标点（流式截断/模型半途停），再补一次结尾。
  // 这一枪只补尾巴、不重写全文：把最近 1200 字给模型，让它接着写完并收束。
  const preClean = cleanChapterText(full);
  const tailClosed = /[。！？…”’」』）)\]】]$/.test(preClean.trim());
  if (!aborted && (countCjk(preClean) < minAccept * 0.9 || !tailClosed)) {
    try {
      const r3 = await chat(
        cfg,
        {
          messages: [
            ...initialMessages,
            { role: "assistant", content: preClean.slice(-1200) },
            {
              role: "user",
              content:
                "上面的正文在结尾处断了。请从断点接着写完本章的最后一部分（150–400 字），让情节落到一个明确的本章收束点，" +
                "最后一句必须以句号或问号结束。不要重复已写内容，不要总结，不要写「本章完」，直接续写正文。",
            },
          ],
          temperature: 0.7,
          maxTokens: 1500,
          timeoutMs: 300_000,
          stage: `chapter.finish.${chapterIdx}`,
          useWriterModel: opts.useWriterModel,
          signal: opts.signal,
          onUsage: logUsage,
        },
      );
      const add = cleanChapterText(r3.text);
      if (countCjk(add) >= 30) full = `${full}\n\n${add}`;
    } catch {
      /* 补尾失败保留原样，交给门禁与人工处理 */
    }
  }

  const cleaned = cleanChapterText(full);
  const cjk = countCjk(cleaned);
  const t1 = now();

  if (cjk === 0) {
    db.prepare(`UPDATE chapter SET status = 'draft', updated_at = ? WHERE id = ?`).run(t1, row.id);
    throw new Error(aborted ? "已中断，本章没有产出内容" : "模型没有返回正文");
  }

  // 体检（规则层，零成本）
  const metrics = computeMetrics(cleaned);
  const gateCtx = buildGateContext(projectId, chapterIdx, db);
  const gateResults = evaluateGates(metrics, gateCtx);
  const verdict = judge(gateResults);

  let status: WriteResult["status"] = aborted
    ? "needs_review"
    : verdict.verdict === "fail"
      ? "needs_review"
      : "generated";

  const version = ((db.prepare(`SELECT max(version) AS v FROM chapter_version WHERE chapter_id = ?`).get(row.id) as unknown as {
    v: number | null;
  })?.v ?? 0) + 1;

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
    t1,
    row.id,
  );

  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, 'gen', ?, ?)`,
  ).run(ulid(), row.id, version, cleaned, cjk, aborted ? "生成中断，保留部分内容" : null, t1);

  // L3 写完即校验：规则层能判定的硬矛盾（负余额/同章两个余额/倒计时倒走）当场标 needs_review，
  // 不必等全书检测才发现；这是零模型成本的拦截。
  // 正文落库后立刻建检索索引：跨章定位、意见检索都靠它
  try {
    indexDoc(db, {
      projectId,
      docKind: "chapter",
      refId: String(chapterIdx),
      title: cleaned.slice(0, 20),
      text: cleaned,
    });
  } catch {
    /* 索引失败不影响正文 */
  }

  let ruleErrors = 0;
  try {
    const rules = verifyContinuity(projectId, db, { from: chapterIdx, to: chapterIdx });
    ruleErrors = rules.filter((r) => r.severity === "error").length;
    if (ruleErrors > 0 && status === "generated") {
      status = "needs_review";
      db.prepare(`UPDATE chapter SET status = 'needs_review', updated_at = ? WHERE id = ?`).run(now(), row.id);
    }
  } catch {
    /* 规则检查失败不影响正文落库 */
  }

  db.prepare(
    `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'pre_deslop', ?)`,
  ).run(
    ulid(),
    projectId,
    row.id,
    version,
    JSON.stringify({
      cjk: metrics.cjk,
      paraCount: metrics.paraCount,
      dialogRatio: metrics.dialogRatio,
      dialogCharRatio: metrics.dialogCharRatio,
      avgSentLen: metrics.avgSentLen,
      aiTotal: metrics.aiTotal,
      aiHits: metrics.aiHits.slice(0, 10),
      explainHard: metrics.explainHard,
      longParagraphs: metrics.longParagraphs,
      tailSignals: metrics.tailSignals,
    }),
    JSON.stringify(gateResults),
    verdict.verdict,
    t1,
  );

  // 章纲状态推进：planned / pending_text 都视为已落正文
  db.prepare(
    `UPDATE outline_chapter SET status = CASE WHEN status IN ('planned','pending_text') THEN 'derived' ELSE status END,
            updated_at = ? WHERE project_id = ? AND chapter_idx = ?`,
  ).run(t1, projectId, chapterIdx);

  return {
    chapterId: row.id,
    chapterIdx,
    wordCount: cjk,
    status,
    verdict: verdict.verdict,
    gates: gateResults,
    summary: `${cjk} 字 · 对话 ${(metrics.dialogRatio * 100).toFixed(0)}% · 句均 ${metrics.avgSentLen} · AI味 ${metrics.aiTotal}`,
    cjk,
    dialogRatio: metrics.dialogRatio,
    aiTotal: metrics.aiTotal,
  };
}

/** 给"只体检不重写"用的轻量入口 */
export function auditChapterText(projectId: string, chapterIdx: number, text: string, db: Db = ensureMigrated()) {
  const metrics = computeMetrics(text);
  const gateResults = evaluateGates(metrics, buildGateContext(projectId, chapterIdx, db));
  return { metrics, gates: gateResults, verdict: judge(gateResults) };
}
