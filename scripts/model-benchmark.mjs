#!/usr/bin/env node
/**
 * NVIDIA 免费模型横向基准（只读主库，不污染真实数据）。
 *
 * 做法：
 *  1. 每个模型 VACUUM INTO 一份独立 DB（data/model-benchmark/<slug>.db）
 *  2. 用真实的 buildChapterContext 生成第 4–6 章，每章 900–1200 字（短章筛查）
 *  3. 用同一套项目设定生成第 22–24 章章纲，检查 JSON / 字段 / 断章多样性
 *  4. 结果增量写 data/model-benchmark-report.json
 *
 * 为什么不是每章 2300 字：
 *   17 个模型 × 3 章 × 2300 字，推理型单章 5–10 分钟，整轮要跑一整天。
 *   先用短章把所有模型筛一遍，胜出者再用 writeChapter 做全量深测（见 --deep）。
 *
 * 用法：
 *   node scripts/model-benchmark.mjs
 *   node scripts/model-benchmark.mjs --only=nvidia/nemotron-3.5-bolt-e4b,z-ai/glm-5.3-flash
 *   node scripts/model-benchmark.mjs --concurrency=3
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const cwd = process.cwd();
const MAIN_DB = path.join(cwd, "data", "novel.db");
const OUT_DIR = path.join(cwd, "data", "model-benchmark");
const REPORT = path.join(cwd, "data", "model-benchmark-report.json");
const PID = "01M7Q467TXHHSQDEY1413A71KZ";
const CHAPTERS = [4, 5, 6];
const OUTLINE_RANGE = { from: 22, to: 24 };
const TARGET_WORDS = 1000;
const CONCURRENCY = Math.max(1, Number(arg("--concurrency") ?? 4));
const ONLY = (arg("--only") ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function arg(name) {
  const hit = process.argv.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : undefined;
}

/**
 * 能写中文正文/纲要的模型。code/vision/translate 也列出来——
 * 用户要的是「所有免费开放模型都跑一次」，跑不动也要有结论。
 */
const CANDIDATES = [
  { id: "google/gemma-3-4b-it", kind: "general", maxTokens: 3072, timeoutMs: 120_000 },
  { id: "google/gemma-3-12b-it", kind: "general", maxTokens: 3072, timeoutMs: 120_000 },
  { id: "google/gemma-4-31b-it", kind: "general", maxTokens: 4096, timeoutMs: 180_000, reuseFullTest: true },
  { id: "meta/muse-glimmer-30b", kind: "general", maxTokens: 4096, timeoutMs: 240_000 },
  { id: "minimaxai/minimax-m3.1-flash", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000 },
  { id: "mistralai/mistral-large-4-1t-a52b", kind: "general", maxTokens: 4096, timeoutMs: 240_000 },
  { id: "moonshotai/kimi-k3.1-pro", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000, reuseFullTest: true },
  { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000 },
  { id: "nvidia/nemotron-3-ultra-550b-a55b", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000 },
  { id: "nvidia/nemotron-3.5-bolt-e4b", kind: "general", maxTokens: 3072, timeoutMs: 120_000 },
  { id: "nvidia/nemotron-3.5-lightning-30b-a3b", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000 },
  { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", kind: "vision", maxTokens: 4096, timeoutMs: 240_000 },
  { id: "nvidia/cosmos-reason2-8b", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000 },
  { id: "stepfun-ai/step-5-preview", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000 },
  { id: "z-ai/glm-5.3-flash", kind: "reasoning", maxTokens: 8192, timeoutMs: 300_000 },
  { id: "bigcode/starcoder2-15b", kind: "code", maxTokens: 2048, timeoutMs: 120_000 },
  { id: "poolside/laguna-xs-2.1", kind: "code", maxTokens: 2048, timeoutMs: 120_000 },
];

const EXCLUDED_REASONS = [
  {
    match: /embed|nvclip|retriever/i,
    reason: "embedding / 检索模型，不产出正文",
  },
  {
    match: /guard|content-safety/i,
    reason: "安全护栏模型，只做审核",
  },
  {
    match: /video-detector|cosmos.*video|nvclip/i,
    reason: "视觉检测模型，不产出中文正文",
  },
  {
    match: /ising-calibration/i,
    reason: "量子校准专用模型",
  },
  {
    match: /riva-translate/i,
    reason: "翻译专用模型，不适合长篇创作",
  },
];

const FALLBACK_CATALOG = [
  "bigcode/starcoder2-15b",
  "google/gemma-3-12b-it",
  "google/gemma-3-4b-it",
  "google/gemma-4-31b-it",
  "meta/muse-glimmer-30b",
  "minimaxai/minimax-m3.1-flash",
  "mistralai/mistral-large-4-1t-a52b",
  "moonshotai/kimi-k3.1-pro",
  "nvidia/ai-synthetic-video-detector",
  "nvidia/cosmos-reason2-8b",
  "nvidia/embed-qa-4",
  "nvidia/ising-calibration-1.5-31b",
  "nvidia/llama-3.1-nemoguard-8b-topic-control",
  "nvidia/llama-3.1-nemotron-safety-guard-8b-v3",
  "nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1",
  "nvidia/llama-3.2-nv-embedqa-1b-v1",
  "nvidia/nemotron-3-embed-1b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3.5-bolt-e4b",
  "nvidia/nemotron-3.5-content-safety",
  "nvidia/nemotron-3.5-embed-1b",
  "nvidia/nemotron-3.5-embed-8b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nv-embedqa-mistral-7b-v2",
  "nvidia/nvclip",
  "nvidia/riva-translate-4b-instruct-v2",
  "poolside/laguna-xs-2.1",
  "snowflake/arctic-embed-l",
  "stepfun-ai/step-5-preview",
  "z-ai/glm-5.3-flash",
];

const outlineChapterSchema = z.object({
  chapterIdx: z.number().int(),
  goal: z.string().min(4),
  scenes: z.array(z.string().min(2)).min(2).max(6),
  cast: z.array(z.string()).max(8).optional(),
  conflict: z.string().min(4),
  infoGain: z.string().min(2),
  hookType: z.string().min(2),
  hookText: z.string().min(4),
  hasPayoff: z.boolean(),
  payoffType: z.string().optional(),
  mustHit: z.array(z.string().min(2)).min(1).max(6),
});
const outlineSchema = z.object({ chapters: z.array(outlineChapterSchema).min(1).max(6) });

const HOOK_TYPES = ["话说一半", "门被推开", "东西到手但不对", "反常识画面", "身份揭穿一半", "时间压力"];

const { openDb, closeDb } = await import("../src/core/db/driver.ts");
const { getLlmConfig, saveLlmConfig } = await import("../src/core/config/store.ts");
const { buildChapterContext } = await import("../src/core/context/chapterContext.ts");
const { chat } = await import("../src/core/llm/client.ts");
const { computeMetrics, countCjk } = await import("../src/core/quality/metrics.ts");
const { parseJsonLoose } = await import("../src/core/llm/jsonRepair.ts");
const { cleanChapterText } = await import("../src/core/chapters/write.ts");
const { getProject } = await import("../src/core/db/repos/project.ts");
const { now, ulid } = await import("../src/core/util/id.ts");

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.rmSync(REPORT, { force: true });

/** 已跑过全量 2400 字/章 + 12 条门禁的模型，直接复用，不重复烧时间 */
let fullTestData = null;
try {
  fullTestData = JSON.parse(fs.readFileSync(path.join(cwd, "data", "ten-chapters-report.json"), "utf8"));
} catch {
  fullTestData = null;
}

const main = new DatabaseSync(MAIN_DB);
const base = (() => {
  const row = main.prepare(`SELECT value_json FROM app_config WHERE key = 'llm'`).get();
  if (!row) throw new Error("主库里没有模型配置");
  return JSON.parse(row.value_json);
})();
if (!base.apiKey || String(base.apiKey).length < 10) throw new Error("主库里没有可用的 API Key");
main.close();

const catalog = await fetchCatalog(base);
const catalogStatus = catalog.map((id) => {
  const candidate = CANDIDATES.find((c) => c.id === id);
  if (candidate) return { id, status: "tested", kind: candidate.kind, reason: "" };
  const hit = EXCLUDED_REASONS.find((e) => e.match.test(id));
  return { id, status: "excluded", kind: "other", reason: hit?.reason ?? "非文本生成模型" };
});

const models = CANDIDATES.filter((c) => ONLY.length === 0 || ONLY.includes(c.id));
console.log(`候选 ${models.length} 个，并发 ${CONCURRENCY}；目录 ${catalog.length} 个`);
console.log(`输出：${REPORT}\n`);

const results = [];
let cursor = 0;

async function worker(workerId) {
  while (true) {
    const i = cursor++;
    if (i >= models.length) return;
    const spec = models[i];
    const t0 = Date.now();
    console.log(`[w${workerId}] === ${spec.id} (${spec.kind}) ===`);
    let row;
    try {
      row = await runModel(spec);
    } catch (e) {
      row = {
        model: spec.id,
        kind: spec.kind,
        status: "failed",
        error: `${e?.code ? e.code + ": " : ""}${e?.message ?? e}`,
        chapters: [],
        outline: null,
        durationSec: +((Date.now() - t0) / 1000).toFixed(1),
      };
      console.log(`[w${workerId}] ${spec.id} 整体失败：${row.error}`);
    }
    row.durationSec = +((Date.now() - t0) / 1000).toFixed(1);
    results[i] = row;
    writeReport();
    console.log(`[w${workerId}] ${spec.id} 完成，用时 ${row.durationSec}s\n`);
  }
}

function writeReport() {
  const ordered = results.filter(Boolean);
  fs.writeFileSync(
    REPORT,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        projectId: PID,
        mode: "screen",
        chaptersPerModel: CHAPTERS.length,
        chapterTargetWords: TARGET_WORDS,
        outlineRange: OUTLINE_RANGE,
        catalog: catalogStatus,
        summary: summarizeModels(ordered),
        models: ordered,
      },
      null,
      2,
    ),
    "utf8",
  );
}

async function runModel(spec) {
  const slug = spec.id.replace(/[^a-z0-9]+/gi, "_");
  const file = path.join(OUT_DIR, `${slug}.db`);
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  {
    const src = new DatabaseSync(MAIN_DB, { readOnly: true });
    src.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    src.close();
  }

  const db = openDb(file);
  const baseCfg = getLlmConfig(db);
  if (!baseCfg) throw new Error("基准库里没有模型配置");
  const cfg = {
    ...baseCfg,
    model: spec.id,
    writerModel: "",
    stageModels: {},
    stageRoles: {},
  };
  saveLlmConfig(cfg, db);

  const row = {
    model: spec.id,
    kind: spec.kind,
    status: "running",
    reusedFullTest: Boolean(spec.reuseFullTest),
    db: file.replace(cwd + path.sep, "").replace(/\\/g, "/"),
    chapters: [],
    outline: null,
    durationSec: 0,
    error: null,
  };

  const project = getProject(PID, db);
  if (!project) throw new Error("项目不存在");

  let prevText =
    (db
      .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(PID, CHAPTERS[0] - 1)?.content) ?? "";

  if (!spec.reuseFullTest) {
    for (const idx of CHAPTERS) {
      try {
        const item = await screenChapter(spec, cfg, db, idx, prevText);
        row.chapters.push(item);
        prevText = item.text;
        console.log(
          `  ch${idx}: ${item.words}字 ${item.dialogChar}%对话 AI${item.ai} ${item.avgSentLen}句/字 ${item.secs}s ${
            item.hookEnd ? "有钩子" : "无钩子"
          }`,
        );
      } catch (e) {
        const item = {
          idx,
          error: `${e?.code ? e.code + ": " : ""}${e?.message ?? e}`,
          generatedAt: new Date().toISOString(),
          secs: 0,
          finishReason: e?.detail ?? "",
        };
        row.chapters.push(item);
        console.log(`  ch${idx} 失败：${item.error}`);
        break;
      }
    }
  }

  try {
    row.outline = await screenOutline(spec, cfg, db, project);
    console.log(
      `  outline: json=${row.outline.jsonOk} 章数=${row.outline.count} 钩子=${row.outline.hooks.join("/")} 爽点=${row.outline.payoffCount} ${row.outline.secs}s`,
    );
  } catch (e) {
    row.outline = {
      jsonOk: false,
      count: 0,
      hooks: [],
      payoffCount: 0,
      goalsUnique: false,
      secs: 0,
      error: `${e?.code ? e.code + ": " : ""}${e?.message ?? e}`,
    };
    console.log(`  outline 失败：${row.outline.error}`);
  }

  row.chapterSummary = summarizeChapters(row.chapters);
  row.outlineSummary = summarizeOutline(row.outline);

  if (spec.reuseFullTest && fullTestData?.byModel?.[spec.id]) {
    row.fullTest = {
      source: "data/ten-chapters-report.json",
      note: "全量 2400 字/章、含 12 条门禁；与短章筛查分数不可直接横比",
      ...fullTestData.byModel[spec.id],
      chapters: (fullTestData.chapters ?? []).filter((c) => c.model === spec.id),
    };
    row.status = row.outline?.jsonOk ? "full-test-reused" : "reused-outline-failed";
  } else if (row.chapters.some((c) => !c.error)) {
    row.status = "ok";
  } else {
    row.status = "failed";
  }

  closeDb(file);
  return row;
}

async function screenChapter(spec, cfg, db, idx, prevText) {
  const ctx = buildChapterContext(PID, idx, db);
  const user = compactUserPrompt(ctx.user);
  const t0 = Date.now();
  const res = await chat(cfg, {
    messages: [
      { role: "system", content: ctx.system },
      { role: "user", content: user },
    ],
    temperature: 0.9,
    maxTokens: spec.maxTokens,
    timeoutMs: spec.timeoutMs,
    maxAttempts: 1,
    stage: `benchmark.chapter.${idx}`,
    onUsage: (u) => logUsage(db, PID, `benchmark.chapter.${idx}`, u),
  });

  let text = cleanChapterText(res.text ?? "");
  let cjk = countCjk(text);
  if (cjk < 120) {
    throw Object.assign(new Error(`返回过短（${cjk} 字，finish=${res.finishReason}）`), {
      detail: `finish=${res.finishReason}`,
    });
  }

  // 和 writeChapter 一样给小模型一次续写机会，否则 300 字的半章会被误判成“能写”
  let calls = 1;
  let completionTokens = res.completionTokens;
  let reasoningTokens = res.reasoningTokens ?? 0;
  let totalMs = res.latencyMs || Date.now() - t0;
  let continued = false;
  let finishReason = res.finishReason;
  if (cjk < 700) {
    try {
      const cont = await chat(cfg, {
        messages: [
          { role: "system", content: ctx.system },
          { role: "user", content: user },
          { role: "assistant", content: text.slice(-1200) },
          {
            role: "user",
            content: `刚才只写了 ${cjk} 字，目标 900–1200 字。请从末尾继续写，不要重复已写内容，不要总结，不要写章节标题，直接续写正文。`,
          },
        ],
        temperature: 0.9,
        maxTokens: spec.maxTokens,
        timeoutMs: spec.timeoutMs,
        maxAttempts: 1,
        stage: `benchmark.chapter.continue.${idx}`,
        onUsage: (u) => logUsage(db, PID, `benchmark.chapter.continue.${idx}`, u),
      });
      const add = cleanChapterText(cont.text ?? "");
      const repeated = add.slice(0, 80) && text.slice(0, 80) === add.slice(0, 80);
      if (!repeated && countCjk(add) >= 50) {
        text = `${text}\n\n${add}`;
        cjk = countCjk(text);
        continued = true;
      }
      calls++;
      completionTokens += cont.completionTokens;
      reasoningTokens += cont.reasoningTokens ?? 0;
      totalMs += cont.latencyMs;
      finishReason = cont.finishReason;
    } catch {
      /* 续写失败就保留首段，不把整章判死 */
    }
  }

  const m = computeMetrics(text);
  const echo = longestCommonSubstring(text.slice(0, 120), prevText.slice(-300));
  const item = {
    idx,
    generatedAt: new Date().toISOString(),
    words: cjk,
    dialogPara: +(m.dialogRatio * 100).toFixed(1),
    dialogChar: +(m.dialogCharRatio * 100).toFixed(1),
    ai: m.aiTotal,
    avgSentLen: m.avgSentLen,
    longParagraphs: m.longParagraphs.length,
    hookEnd: m.tailSignals.length > 0 || /[？?！!…]["”]?$/.test(text.slice(-80)),
    tailSignals: m.tailSignals,
    openingEcho: echo,
    secs: +(totalMs / 1000).toFixed(1),
    calls,
    continued,
    finishReason,
    promptTokens: res.promptTokens,
    completionTokens,
    reasoningTokens,
    first200: text.slice(0, 200),
    last200: text.slice(-200),
    error: null,
    text,
  };

  db.prepare(
    `UPDATE chapter SET content = ?, word_count = ?, status = 'generated', updated_at = ?
      WHERE project_id = ? AND chapter_idx = ?`,
  ).run(text, cjk, Date.now(), PID, idx);

  return item;
}

async function screenOutline(spec, cfg, db, project) {
  const vols = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter, goal, climax_json FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(PID);
  const due = db
    .prepare(
      `SELECT key, due_chapter FROM foreshadow
        WHERE project_id = ? AND due_chapter BETWEEN ? AND ? ORDER BY due_chapter`,
    )
    .all(PID, OUTLINE_RANGE.from, OUTLINE_RANGE.to);

  const volText = vols
    .filter((v) => v.to_chapter >= OUTLINE_RANGE.from && v.from_chapter <= OUTLINE_RANGE.to)
    .map((v) => `第 ${v.idx} 卷《${v.title}》（${v.from_chapter}–${v.to_chapter} 章）：目标 ${v.goal}`)
    .join("\n");

  const system = [
    "你是这本书的细纲作者。把给定的章号区间排成章纲。",
    "只输出 JSON，不要解释、不要 markdown 代码块。",
    "",
    "【硬规则】",
    "1. 每章必须有 goal（一句话，不能与其它章重复）、2–5 个 scenes、conflict、infoGain、hookType + hookText、mustHit（1–4 条具体动作）。",
    "2. 本批至少 1 章 hasPayoff=true，并在 payoffType 里写清是什么爽点。",
    `3. 连续 3 章不得使用同一种 hookType；本批 3 章必须三种不同。可选值：${HOOK_TYPES.join("|")}。`,
    "4. cast 只能使用已登记的人物名。",
    "5. 不得新增与设定冲突的势力、地名。",
    "",
    "【输出格式 · 只输出 chapters 这一个键】",
    '{"chapters":[{"chapterIdx":22,"goal":"一句话目标","scenes":["场景1","场景2"],"cast":["已登记人物名"],"conflict":"核心阻力","infoGain":"读者新知道什么","hookType":"话说一半","hookText":"章末那一句","hasPayoff":true,"payoffType":"打脸","mustHit":["必须兑现的具体动作"]}]}',
  ].join("\n");

  const user = [
    `书名：${project.title}｜${project.channel ?? ""} · ${project.genre ?? ""}`,
    `本次区间：第 ${OUTLINE_RANGE.from}–${OUTLINE_RANGE.to} 章（共 ${OUTLINE_RANGE.to - OUTLINE_RANGE.from + 1} 章，必须一章不漏）`,
    "",
    "【世界硬约束】",
    project.world_digest ?? "（无）",
    "",
    "【本区间涉及的卷】",
    volText || "（无）",
    "",
    due.length ? `【本区间必须回收的伏笔】\n${due.map((f) => `- ${f.key}（第 ${f.due_chapter} 章前）`).join("\n")}` : "",
    "",
    `请输出第 ${OUTLINE_RANGE.from}–${OUTLINE_RANGE.to} 章的章纲。`,
  ]
    .filter(Boolean)
    .join("\n");

  const t0 = Date.now();
  const res = await chat(cfg, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    json: true,
    temperature: 0.8,
    maxTokens: spec.maxTokens,
    timeoutMs: spec.timeoutMs,
    maxAttempts: 1,
    stage: "benchmark.outline",
    onUsage: (u) => logUsage(db, PID, "benchmark.outline", u),
  });

  const parsed = parseJsonLoose(res.text ?? "");
  const out = {
    jsonOk: parsed.ok,
    repaired: parsed.ok ? parsed.repaired : false,
    count: 0,
    chapters: [],
    hooks: [],
    payoffCount: 0,
    goalsUnique: false,
    fieldsOk: false,
    secs: +((res.latencyMs || Date.now() - t0) / 1000).toFixed(1),
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
    reasoningTokens: res.reasoningTokens ?? 0,
    finishReason: res.finishReason,
    rawHead: parsed.ok ? "" : String(res.text ?? "").slice(0, 500),
    error: parsed.ok ? null : `JSON 无效：${parsed.error}`,
  };
  if (!parsed.ok) return out;

  const checked = outlineSchema.safeParse(parsed.value);
  const items = checked.success
    ? checked.data.chapters
    : Array.isArray(parsed.value?.chapters)
      ? parsed.value.chapters
      : [];

  out.count = items.length;
  out.chapters = items.map((c) => ({
    chapterIdx: c.chapterIdx,
    goal: c.goal,
    hookType: c.hookType,
    hookText: c.hookText,
    hasPayoff: c.hasPayoff,
    scenes: Array.isArray(c.scenes) ? c.scenes.length : 0,
    mustHit: Array.isArray(c.mustHit) ? c.mustHit.length : 0,
  }));
  out.hooks = Array.from(new Set(items.map((c) => c.hookType).filter(Boolean)));
  out.payoffCount = items.filter((c) => c.hasPayoff === true).length;
  const goals = items.map((c) => String(c.goal ?? "").replace(/[，。、；\s]/g, "")).filter(Boolean);
  out.goalsUnique = goals.length === new Set(goals).size;
  out.fieldsOk = checked.success;
  if (!checked.success) {
    out.error = checked.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("；");
  }

  return out;
}

function compactUserPrompt(user) {
  return (
    user.replace(
      /目标字数：约\s*\d+\s*字（[^）]*）/g,
      `目标字数：约 ${TARGET_WORDS} 字（900–1200 之间）`,
    ) +
    `\n\n【基准测试要求】本次写 900–1200 字的完整一章，保持章末断章；不要写标题、不要解释、不要总结。`
  );
}

function logUsage(db, projectId, stage, u) {
  try {
    db.prepare(
      `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
       VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
    ).run(ulid(), projectId, stage, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
  } catch {
    /* 基准日志失败不影响主流程 */
  }
}

function summarizeChapters(chapters) {
  const ok = chapters.filter((c) => !c.error);
  if (ok.length === 0) {
    return { attempted: chapters.length, ok: 0, score: 0, avgWords: 0, avgDialogChar: 0, avgAI: 0, avgSentLen: 0, hookRate: 0, avgSecs: 0 };
  }
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const avgWords = avg(ok.map((c) => c.words));
  const avgDialogChar = avg(ok.map((c) => c.dialogChar));
  const avgAI = avg(ok.map((c) => c.ai));
  const avgSentLen = avg(ok.map((c) => c.avgSentLen));
  const hookRate = avg(ok.map((c) => (c.hookEnd ? 1 : 0)));
  const avgSecs = avg(ok.map((c) => c.secs));

  const dialogScore = clamp(1 - Math.abs(avgDialogChar - 40) / 25);
  const aiScore = clamp(1 - avgAI / 12);
  const sentScore = clamp(1 - Math.abs(avgSentLen - 10) / 10);
  const hookScore = hookRate;
  const wordScore = clamp(avgWords / 900);
  const completion = ok.length / CHAPTERS.length;
  const score =
    100 *
    (0.3 * dialogScore +
      0.25 * aiScore +
      0.15 * sentScore +
      0.15 * hookScore +
      0.1 * wordScore +
      0.05 * completion);

  return {
    attempted: chapters.length,
    ok: ok.length,
    avgWords: +avgWords.toFixed(0),
    avgDialogChar: +avgDialogChar.toFixed(1),
    avgAI: +avgAI.toFixed(1),
    avgSentLen: +avgSentLen.toFixed(1),
    hookRate: +(hookRate * 100).toFixed(0),
    avgSecs: +avgSecs.toFixed(1),
    score: +score.toFixed(1),
  };
}

function summarizeOutline(outline) {
  if (!outline) return { score: 0 };
  let score = 0;
  if (outline.jsonOk) score += 30;
  if (outline.count === OUTLINE_RANGE.to - OUTLINE_RANGE.from + 1) score += 15;
  if (outline.fieldsOk) score += 20;
  if ((outline.hooks?.length ?? 0) >= 3) score += 15;
  if ((outline.payoffCount ?? 0) >= 1) score += 10;
  if (outline.goalsUnique) score += 10;
  return { score };
}

function summarizeModels(rows) {
  const prose = [...rows]
    .filter((r) => !r.reusedFullTest && r.chapterSummary && r.chapterSummary.ok > 0)
    .sort((a, b) => b.chapterSummary.score - a.chapterSummary.score)
    .map((r) => ({
      model: r.model,
      score: r.chapterSummary.score,
      ok: r.chapterSummary.ok,
      avgSecs: r.chapterSummary.avgSecs,
    }));
  const outline = [...rows]
    .filter((r) => r.outlineSummary)
    .sort((a, b) => b.outlineSummary.score - a.outlineSummary.score)
    .map((r) => ({ model: r.model, score: r.outlineSummary.score, jsonOk: r.outline?.jsonOk, count: r.outline?.count }));
  const fullTest = rows
    .filter((r) => r.fullTest)
    .map((r) => ({
      model: r.model,
      avgWords: r.fullTest.avgWords,
      avgDialogChar: r.fullTest.avgDialogChar,
      avgAI: r.fullTest.avgAI,
      avgSentLen: r.fullTest.avgSentLen,
      pass: r.fullTest.pass,
      count: r.fullTest.count,
    }));
  return { proseTop: prose.slice(0, 5), outlineTop: outline.slice(0, 5), fullTest };
}

function longestCommonSubstring(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  const dp = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev + 1;
        if (dp[j] > best) best = dp[j];
      } else {
        dp[j] = 0;
      }
      prev = tmp;
    }
  }
  return best;
}

function clamp(v) {
  return Math.max(0, Math.min(1, v));
}

async function fetchCatalog(cfg) {
  try {
    const res = await fetch(`${String(cfg.baseUrl).replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return FALLBACK_CATALOG;
    const json = await res.json();
    const ids = (json.data ?? []).map((m) => m.id).filter(Boolean);
    return ids.length ? ids : FALLBACK_CATALOG;
  } catch {
    return FALLBACK_CATALOG;
  }
}

// 每章生成到一半时 results[i] 还未赋值；用占位保持顺序无意义，按完成顺序展示即可。
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, models.length) }, (_, i) => worker(i + 1)));
writeReport();

const final = JSON.parse(fs.readFileSync(REPORT, "utf8"));
console.log("\n=== 筛查结果 ===");
console.log("正文 Top5：", final.summary.proseTop);
console.log("纲要 Top5：", final.summary.outlineTop);
console.log(`报告：${REPORT}`);
