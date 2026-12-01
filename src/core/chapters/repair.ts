import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chat } from "../llm/client.ts";
import { computeMetrics, countCjk } from "../quality/metrics.ts";
import type { GateResult } from "../quality/gates.ts";
import { reviseChapter } from "./revise.ts";
import { pruneChapterVersions } from "./versions.ts";
import { writeChapter, auditChapterText, cleanChapterText, type WriteResult } from "./write.ts";

/**
 * 「重新生成」不再是一枪定生死：写完先体检，没过就按失败项返修，最多几轮，
 * 最后留质量最好的一版。以前手动重新生成只调一次 writeChapter，门禁挂了
 * 就原样报「未通过」，用户只能反复点、反复失败（第 125 章章末平收就是这么卡住的）。
 *
 * 两种返修方式的选择：
 *  - 失败项是「章末断章 / 对话占比 / 超长段 / AI 味 / 复读 / 新专名」这种局部问题：
 *    走 reviseChapter 定点修（保留剧情走向，只改被点名的毛病），比整章重写省时、也不容易把剧情改散；
 *  - 失败项是「必达点没落地 / 事实冲突 / 视角乱切 / 结尾截断 / 开头没冲突」这类伤筋动骨的：
 *    整章重写，writeChapter 会把上一版的失败项写进要求。
 * 定点修一轮没改善就改用整章重写，避免同一套提示反复撞墙。
 */

/** 局部问题：可以定点返修，不必整章重写 */
const LOCAL_GATE_KEYS = new Set(["hook", "dialog", "longPara", "ai", "repeat", "newNames"]);

export interface RepairOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  onDelta?: (delta: string, full: string) => void;
  /** 总共最多写/修几次（含第一次），默认 3；给 1 就是旧的「一枪定生死」 */
  maxAttempts?: number;
  /** 用更便宜的正文模型（批量/巡航里通常不传，手动也走默认模型） */
  useWriterModel?: boolean;
}

export interface RepairAttempt {
  attempt: number;
  kind: "write" | "revise";
  verdict: string;
  fails: string[];
  wordCount: number;
}

export interface RepairResult {
  verdict: WriteResult["verdict"];
  gates: GateResult[];
  wordCount: number;
  status: WriteResult["status"];
  attempts: RepairAttempt[];
  /** 最终留在库里的是第几次尝试 */
  keptAttempt: number;
  /** 最后一轮比之前差，已回滚到更好的版本 */
  restored: boolean;
  /** 最后只差章末断章，单独重写了结尾 */
  endingRepaired: boolean;
}

/** 门禁打分：硬伤权重远高于风格项，用来判断「这一版是不是比上一版好」 */
export function scoreGates(gates: GateResult[]): { hard: GateResult[]; fails: GateResult[]; score: number } {
  const fails = gates.filter((g) => g.status === "fail");
  const hard = fails.filter((g) => g.key !== "wordCeiling");
  const warns = gates.filter((g) => g.status === "fail" && g.level === "warn");
  return { hard, fails, score: hard.length * 1000 + fails.length * 10 + warns.length };
}

/** 硬性失败项（不算字数上限：靠压缩解决，不该为它重写正文） */
export function hardFails(gates: GateResult[]): GateResult[] {
  return gates.filter((g) => g.status === "fail" && g.key !== "wordCeiling");
}

function readContent(projectId: string, chapterIdx: number, db: Db): string {
  const row = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { content: string } | undefined;
  return row?.content ?? "";
}

/**
 * 把「最好的一版」写回章节：正文、字数、状态、版本号一起更新，并留一条版本记录，
 * 用户仍然能在版本历史里找回来。
 */
function restoreContent(
  projectId: string,
  chapterIdx: number,
  content: string,
  gates: GateResult[],
  verdict: WriteResult["verdict"],
  db: Db,
  note = "重新生成后的返修里，这一版质量最好，已保留",
): { wordCount: number; status: WriteResult["status"] } {
  const row = db
    .prepare(`SELECT id FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { id: string } | undefined;
  if (!row) throw new Error("章节不存在，无法回滚到更好的一版");

  const wordCount = countCjk(content);
  const metrics = computeMetrics(content);
  const status: WriteResult["status"] = verdict === "fail" ? "needs_review" : "generated";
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
    content,
    wordCount,
    status,
    version,
    JSON.stringify({ verdict, errors: gates.filter((g) => g.status === "fail").length, warns: 0 }),
    t,
    row.id,
  );

  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
  ).run(ulid(), row.id, version, content, wordCount, note, t);

  db.prepare(
    `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'manual', ?)`,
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
      tailPatterns: metrics.tailPatterns,
    }),
    JSON.stringify(gates),
    verdict,
    t,
  );

  try {
    pruneChapterVersions(projectId, chapterIdx, db);
  } catch {
    /* 版本清理失败不影响正文 */
  }
  return { wordCount, status };
}

/**
 * 用库里当前的正文重跑一遍门禁，并落一条 chapter_quality（stage=manual）。
 *
 * 重新生成时「体检 → 返修 → 结算」中间会改好几次正文，最后一条体检记录未必对应当前正文；
 * 面板读的是最新一条，不重跑就会出现「正文早改好了，面板还挂着上一版的未通过」。
 * 纯规则计算，零模型成本。
 */
export function auditAndStore(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
): ReturnType<typeof auditChapterText> {
  const ch = db
    .prepare(`SELECT id, content, current_version FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as
    | { id: string; content: string; current_version: number }
    | undefined;
  if (!ch?.content) throw new Error("本章还没有正文，无法体检");

  const r = auditChapterText(projectId, chapterIdx, ch.content, db);
  const m = r.metrics;
  db.prepare(
    `INSERT INTO chapter_quality (id, project_id, chapter_id, version, metrics_json, gate_json, rubric_json, verdict, stage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'manual', ?)`,
  ).run(
    ulid(),
    projectId,
    ch.id,
    ch.current_version,
    JSON.stringify({
      cjk: m.cjk,
      paraCount: m.paraCount,
      dialogRatio: m.dialogRatio,
      dialogCharRatio: m.dialogCharRatio,
      avgSentLen: m.avgSentLen,
      aiTotal: m.aiTotal,
      aiHits: m.aiHits.slice(0, 10),
      explainHard: m.explainHard,
      longParagraphs: m.longParagraphs,
      tailSignals: m.tailSignals,
      tailPatterns: m.tailPatterns,
    }),
    JSON.stringify(r.gates),
    r.verdict.verdict,
    now(),
  );
  return r;
}

/**
 * 把正文拆成「前面的正文」和「最后几段」：结尾重写只需要最后 3–6 段。
 */
export function splitEnding(content: string): { head: string; tail: string } | null {
  const paras = content
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length < 4) return null;
  const picked: string[] = [];
  let tailChars = 0;
  for (let i = paras.length - 1; i >= 0 && picked.length < 6; i--) {
    picked.unshift(paras[i]!);
    tailChars += countCjk(paras[i]!);
    if (tailChars >= 160) break;
  }
  while (picked.length > 3 && countCjk(picked.join("\n")) > 700) picked.shift();
  const head = paras.slice(0, paras.length - picked.length).join("\n\n");
  const tail = picked.join("\n\n");
  if (countCjk(head) < 200 || countCjk(tail) < 60) return null;
  return { head, tail };
}

/**
 * 只重写章末结尾。
 *
 * 整章返修经常改不动「平收」：模型要么把最后一段写成总结，要么在结尾复读、凑字数，
 * 越修越糟（第 211 章就是这样）。把失败项收窄到只剩「章末断章」时，直接换掉最后几段，
 * 成本是一次短调用，也最不容易伤到前面的剧情。
 *
 * 新结尾必须真的过门禁才写库：还是平收就放弃，保留原版，不制造「越修越差」。
 */
export async function repairEnding(
  projectId: string,
  chapterIdx: number,
  opts: RepairOptions = {},
  db: Db = ensureMigrated(),
): Promise<{ verdict: WriteResult["verdict"]; gates: GateResult[]; wordCount: number } | null> {
  const content = readContent(projectId, chapterIdx, db);
  if (!content.trim()) return null;

  const current = auditChapterText(projectId, chapterIdx, content, db);
  const fails = hardFails(current.gates);
  if (fails.length === 0 || fails.some((g) => g.key !== "hook")) return null;

  const split = splitEnding(content);
  if (!split) return null;

  const oc = db
    .prepare(`SELECT hook_type, hook_text FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { hook_type: string | null; hook_text: string | null } | undefined;

  const cfg = requireLlm(db);
  const requirement = [
    oc?.hook_type ? `本章要的断章方式：${oc.hook_type}` : "本章要一个真断章，不要平收",
    oc?.hook_text ? `章纲里这句意思必须落地：「${oc.hook_text}」` : "",
    "最后一句要留下新的麻烦、新信息，或一句没说完的话；不要总结、不要感慨、不要顿悟，不要用「后来…」「从此…」收束。",
    "不要重复上文已经写过的话或段落，不要靠复读凑字数；每段不超过 80 字。",
  ]
    .filter(Boolean)
    .join("\n");

  const user = [
    "只重写下面这段结尾，本章前面的正文保持不动，剧情不许改。",
    "",
    "【断章要求】",
    requirement,
    "",
    "【上文最后一段（只用于衔接，不要重复输出）】",
    split.head.slice(-400),
    "",
    "【现在的结尾（整体替换）】",
    split.tail,
    "",
    "直接输出替换后的结尾：3–6 段，只输出结尾正文本身，不要标题、不要解释、不要「结尾：」这类标签。",
  ].join("\n");

  const res = await chat(cfg, {
    messages: [
      { role: "system", content: "你是这本书的改稿编辑，只改拿到的这段结尾，不改剧情。" },
      { role: "user", content: user },
    ],
    temperature: 0.7,
    maxTokens: 1200,
    timeoutMs: 180_000,
    stage: `chapter.tail.${chapterIdx}`,
    signal: opts.signal,
  });

  let tail = cleanChapterText(res.text, projectId).trim();
  tail = tail
    .replace(/^```[a-zA-Z]*\s*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();
  tail = tail.replace(/^(改写后的结尾|替换后的结尾|修订后的结尾|结尾)[:：]\s*/u, "").trim();

  const tailCjk = countCjk(tail);
  const curCjk = countCjk(content);
  // 结尾太短/太长/把上文抄回来，都当失败，别往库里写
  if (tailCjk < 100 || tailCjk > 900) return null;
  if (tail.includes(split.head.slice(-40))) return null;

  const nextContent = `${split.head}\n\n${tail}`;
  const nextCjk = countCjk(nextContent);
  if (Math.abs(nextCjk - curCjk) > 350) return null;

  const next = auditChapterText(projectId, chapterIdx, nextContent, db);
  if (hardFails(next.gates).some((g) => g.key === "hook")) return null;

  const saved = restoreContent(
    projectId,
    chapterIdx,
    nextContent,
    next.gates,
    next.verdict.verdict,
    db,
    "只重写了章末结尾，让本章断章落地",
  );
  return { verdict: next.verdict.verdict, gates: next.gates, wordCount: saved.wordCount };
}

/**
 * 写一章并返修到尽量能过门禁。
 * 调用方（手动「重新生成」、单章接口）写完还要接摘要/状态卡/结算，这里只负责把正文写好。
 */
export async function writeAndRepair(
  projectId: string,
  chapterIdx: number,
  opts: RepairOptions = {},
  db: Db = ensureMigrated(),
): Promise<RepairResult> {
  const maxAttempts = Math.max(1, Math.min(4, Math.floor(opts.maxAttempts ?? 3)));
  const attempts: RepairAttempt[] = [];
  let last: { verdict: WriteResult["verdict"]; gates: GateResult[]; wordCount: number } | null = null;
  let best: { verdict: WriteResult["verdict"]; gates: GateResult[]; wordCount: number; content: string; index: number; score: number } | null = null;
  let lastKind: RepairAttempt["kind"] | null = null;
  /** 上一次定点返修面对的门禁签名：同一批门禁修过还不动，就该改整章重写了 */
  let revisedSignature = "";

  // 先给「库里现有的这一版」记一个基准分：重写如果反而不如原稿，就保留原稿，
  // 别让用户反复点「重新生成」把自己越修越差。基准体检不调模型（纯规则）。
  const baselineContent = readContent(projectId, chapterIdx, db);
  let baseline: { score: number; verdict: WriteResult["verdict"]; gates: GateResult[]; wordCount: number } | null = null;
  if (baselineContent.trim().length > 0) {
    try {
      const b = auditChapterText(projectId, chapterIdx, baselineContent, db);
      baseline = {
        score: scoreGates(b.gates).score,
        verdict: b.verdict.verdict,
        gates: b.gates,
        wordCount: b.metrics.cjk,
      };
    } catch {
      baseline = null;
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.signal?.aborted) throw new Error("已停止");

    let kind: RepairAttempt["kind"] = "write";
    if (attempt > 1) {
      const fails = last ? hardFails(last.gates) : [];
      // 上一轮已经全绿就不用再折腾
      if (fails.length === 0) break;
      const local = fails.every((g) => LOCAL_GATE_KEYS.has(g.key));
      const signature = fails.map((g) => g.key).join(",");
      // 同一批门禁定点修过一轮还是原样 => 换整章重写，别再撞同一堵墙
      const useRevise = local && !(lastKind === "revise" && signature === revisedSignature);
      if (useRevise) {
        kind = "revise";
        revisedSignature = signature;
        opts.onProgress?.(
          `第 ${chapterIdx} 章：${fails.map((g) => g.name).join("、")} 没过，正在定点返修（第 ${attempt}/${maxAttempts} 次）…`,
        );
        try {
          const rv = await reviseChapter(
            projectId,
            chapterIdx,
            { gateKeys: fails.map((g) => g.key), signal: opts.signal, temperature: 0.5 },
            db,
          );
          last = { verdict: rv.verdict, gates: rv.gates, wordCount: rv.wordCount };
        } catch (e) {
          if (opts.signal?.aborted) throw e;
          // 定点修这条路走不通（模型超时/返回太短），退回整章重写
          kind = "write";
        }
      }
      if (kind === "write") {
        opts.onProgress?.(
          `第 ${chapterIdx} 章：${fails.map((g) => g.name).join("、")} 没过，正在整章重写（第 ${attempt}/${maxAttempts} 次）…`,
        );
      }
    }

    if (kind === "write") {
      const wrote = await writeChapter(
        {
          projectId,
          chapterIdx,
          signal: opts.signal,
          useWriterModel: opts.useWriterModel,
          onDelta: opts.onDelta,
          onNotice: (message) => opts.onProgress?.(message),
        },
        db,
      );
      last = { verdict: wrote.verdict, gates: wrote.gates, wordCount: wrote.wordCount };
    }
    if (!last) continue;

    const content = readContent(projectId, chapterIdx, db);
    const { hard, score } = scoreGates(last.gates);
    attempts.push({
      attempt,
      kind,
      verdict: last.verdict,
      fails: last.gates.filter((g) => g.status === "fail").map((g) => g.key),
      wordCount: last.wordCount,
    });
    lastKind = kind;
    if (!best || score < best.score) {
      best = { verdict: last.verdict, gates: last.gates, wordCount: last.wordCount, content, index: attempt, score };
    }
    opts.onProgress?.(
      `第 ${chapterIdx} 章第 ${attempt} 次体检：${last.wordCount} 字，判定 ${last.verdict}` +
        (hard.length ? `，未过：${hard.map((g) => g.name).join("、")}` : "，硬性门禁已全过"),
    );
  }

  if (!best || !last) throw new Error("重新生成没有产出正文，请重试或换模型");

  // 最后一轮不如之前某一轮：把更好的那版写回去，别让「修坏了」留在库里
  let restored = false;
  if (best.index !== attempts.length) {
    const r = restoreContent(projectId, chapterIdx, best.content, best.gates, best.verdict, db);
    restored = true;
    best.wordCount = r.wordCount;
    opts.onProgress?.(
      `第 ${chapterIdx} 章：最后一次重写反而更差，已回滚到第 ${best.index} 次（质量更好的那一版）。`,
    );
  }

  // 只差章末断章：整章返修改不动「平收」，单独换掉最后几段最有效
  let endingRepaired = false;
  const leftFails = hardFails(best.gates);
  if (leftFails.length > 0 && leftFails.every((g) => g.key === "hook")) {
    opts.onProgress?.(`第 ${chapterIdx} 章：只差章末断章，正在单独重写结尾…`);
    try {
      const fixed = await repairEnding(projectId, chapterIdx, opts, db);
      if (fixed) {
        best = { ...best, verdict: fixed.verdict, gates: fixed.gates, wordCount: fixed.wordCount };
        endingRepaired = true;
        opts.onProgress?.(`第 ${chapterIdx} 章：结尾已重写，判定 ${fixed.verdict}。`);
      } else {
        opts.onProgress?.(`第 ${chapterIdx} 章：新结尾仍然平收，保留原版结尾，请在页面上手动改最后一段。`);
      }
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      opts.onProgress?.(`第 ${chapterIdx} 章：结尾重写没有成功（${(e as Error).message}），保留原版。`);
    }
  }

  // 这一轮重写/返修要是连原稿都不如，就保留原稿：重新生成只做「不降级」的改动
  if (baseline && baseline.score < best.score) {
    const r = restoreContent(projectId, chapterIdx, baselineContent, baseline.gates, baseline.verdict, db);
    best = {
      verdict: baseline.verdict,
      gates: baseline.gates,
      wordCount: r.wordCount,
      content: baselineContent,
      index: 0,
      score: baseline.score,
    };
    restored = true;
    endingRepaired = false;
    opts.onProgress?.(`第 ${chapterIdx} 章：这一轮重写没有超过原稿，已保留原来的那一版（不降级）。`);
  }

  return {
    verdict: best.verdict,
    gates: best.gates,
    wordCount: best.wordCount,
    status: best.verdict === "fail" ? "needs_review" : "generated",
    attempts,
    keptAttempt: best.index,
    restored,
    endingRepaired,
  };
}
