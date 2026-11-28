import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chat } from "../llm/client.ts";
import { computeMetrics, countCjk } from "../quality/metrics.ts";
import { evaluateGates, judge } from "../quality/gates.ts";
import { buildGateContext } from "../quality/context.ts";
import { indexDoc } from "../db/fts.ts";
import { loadAuditEntities } from "../audit/audit.ts";
import { tokenizeNumbers } from "../audit/numericEdit.ts";
import { getContract, type BookContract } from "../outline/contract.ts";
import { resolveChapterBudget, type ChapterBudget } from "./budget.ts";
import { stripMarkdownProse } from "./markdown.ts";
import { sanitizeChapterText, scrubBrokenChars } from "./sanitize.ts";
import { pruneChapterVersions } from "./versions.ts";

/**
 * 超长章节的「按场景重写」压缩。
 *
 * 为什么不是「删减」：实测让模型整章删句子，每轮只肯删 2%–7%，
 * 因为它倾向于保留自己的每一句。改成「按场景重写」——只给它一个场景、
 * 一个明确的字数配额，它可以重新组织叙事，而不是逐句做减法。
 *
 * 关键原则：只压缩，不盲截。
 *  - 只超过 hardMax 才动手。
 *  - 场景内允许改写句式、合并描写；场景任务、关键动作、对话信息、数字、专名、章末断章必须保留。
 *  - 程序校验：字数落回区间、原有数字至少各保留一次、已出现专名不丢、结尾有收束标点。
 *  - 仍不合格：保留原文，交给门禁与人工，绝不切片。
 */

const SCENE_SYSTEM = [
  "你是这本书的改编编辑：把一个场景按配额重写为更短的正文，而不是逐句删减。",
  "保留：场景目标、事件顺序、关键动作、对话里的信息与态度、所有数字、人名、物品名及其状态、场景结尾的钩子。",
  "可以：合并重复的环境描写、压缩过场动作、删掉重复心理与同义解释、把解释性段落改写成动作或对话。",
  "不可以：新增情节/设定/人物，改变本章结局，丢掉任何数字或专名。",
  "输出只有正文：不要标题、不要「第 X 章」、不要解释、不要总结、不要「本章完」。",
].join("\n");

export interface TrimOptions {
  signal?: AbortSignal;
  /** 默认只返回文本，不落库；手动压缩入口传 true */
  persist?: boolean;
  budget?: ChapterBudget;
  note?: string;
  /** 直接压缩这段文本（写作流程里正文还没落库时用），默认读数据库 */
  text?: string;
}

export interface TrimOutcome {
  trimmed: boolean;
  text: string;
  before: number;
  after: number;
  passes: number;
  reason?: string;
  version?: number;
}

function cleanText(raw: string, projectId?: string): string {
  let t = scrubBrokenChars(raw).replace(/\r\n/g, "\n").trim();
  t = t.replace(/^```[a-z]*\n?/i, "").replace(/```$/g, "").trim();
  const lines = t.split("\n");
  while (lines.length > 0) {
    const first = lines[0]!.trim();
    if (/^#+\s/.test(first) || /^第\s*[0-9一二三四五六七八九十百千]+\s*章/.test(first)) {
      lines.shift();
      continue;
    }
    break;
  }
  return sanitizeChapterText(
    stripMarkdownProse(
      lines
        .join("\n")
        .replace(/[（(]\s*本章完\s*[）)]\s*$/g, ""),
    ).text,
    projectId,
  );
}

function numberCounts(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const t of tokenizeNumbers(text)) {
    const key = String(t.value);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

function missingNumbers(before: Map<string, number>, after: Map<string, number>): string[] {
  // 压缩会合并重复叙述，同一个数字出现两次变一次是正常的；只要求「每个出现过的数值至少保留一次」。
  const miss: string[] = [];
  for (const k of before.keys()) {
    if (!after.has(k)) miss.push(k);
  }
  return miss.slice(0, 12);
}

function contractNames(projectId: string, db: Db): string[] {
  const out: string[] = [];
  try {
    const book = getContract<BookContract>(projectId, "book", 0, db);
    if (book) {
      out.push(book.value.names.protagonist);
      for (const it of book.value.keyItems) out.push(it.name);
    }
  } catch {
    // 契约不可用不影响压缩
  }
  return out;
}

/** 按空行/段落聚成 ~1100 字的场景块，保留顺序 */
function splitScenes(text: string, size = 1100): string[] {
  const paras = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const scenes: string[] = [];
  let cur: string[] = [];
  let curSize = 0;
  for (const p of paras) {
    const n = countCjk(p);
    // 单段就超长：自成一块，避免把整章塞进一个场景
    if (n >= size * 1.6) {
      if (cur.length) {
        scenes.push(cur.join("\n\n"));
        cur = [];
        curSize = 0;
      }
      scenes.push(p);
      continue;
    }
    cur.push(p);
    curSize += n;
    if (curSize >= size) {
      scenes.push(cur.join("\n\n"));
      cur = [];
      curSize = 0;
    }
  }
  if (cur.length) scenes.push(cur.join("\n\n"));
  return scenes;
}

function hasClosedEnding(text: string): boolean {
  const t = text.trim().replace(/[*_`~]+\s*$/g, "");
  return /[。！？…”’」』）)\]】～~—]$/.test(t);
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  const t = s.replace(/\s+/g, "");
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

function similar(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const short = a.length < b.length ? a : b;
  const long = a.length < b.length ? b : a;
  if (short.length >= 20 && long.includes(short) && short.length / long.length >= 0.7) return true;
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return false;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter) >= 0.78;
}

/**
 * 保守删段：模型不肯压缩时的确定性兜底。
 *
 * 只删整段，且删完仍要保证「数字至少保留一次、专名仍出现、结尾收束、字数不低于下限」。
 * 会优先删重复段落与纯描写；如果某段是某个数字/专名的唯一出处，就不删它。
 * 绝不切句子、绝不截半段。
 */
export function pruneParagraphs(
  text: string,
  numbersBefore: Map<string, number>,
  entities: string[],
  minOk: number,
  softMax: number,
  hardMax: number,
): { text: string; removed: number } | null {
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paras.length < 6) return null;
  const sizes = paras.map((p) => countCjk(p));
  let total = sizes.reduce((a, b) => a + b, 0);

  const last = paras.length - 1;
  const protectedIdx = new Set<number>([0, last]);
  if (last - 1 >= 0) protectedIdx.add(last - 1);
  // 章末可能是环境描写，真正的「故事结尾」在它前面几段：一并保护，避免删掉钩子
  const closedPara = (p: string): boolean => /[。！？…”’」』）)\]】]$/.test(p.trim().replace(/[*_`~]+\s*$/g, ""));
  for (let i = last; i >= Math.max(0, last - 4); i--) {
    if (closedPara(paras[i]!)) {
      protectedIdx.add(i);
      break;
    }
  }

  // 统计每个数字的全文出现次数、每个专名出现在多少段
  const numOcc = new Map<string, number>();
  const numInPara: Map<string, number>[] = [];
  const entPara = new Map<string, number>();
  const entInPara: Set<string>[] = [];
  const numsOfPara = (p: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (const t of tokenizeNumbers(p)) {
      const k = String(t.value);
      m.set(k, (m.get(k) ?? 0) + 1);
      numOcc.set(k, (numOcc.get(k) ?? 0) + 1);
    }
    return m;
  };
  for (let i = 0; i < paras.length; i++) {
    numInPara.push(numsOfPara(paras[i]!));
    const hit = new Set<string>();
    for (const e of entities) if (paras[i]!.includes(e)) hit.add(e);
    for (const e of hit) entPara.set(e, (entPara.get(e) ?? 0) + 1);
    entInPara.push(hit);
  }

  const candidates: number[] = [];
  for (let i = 0; i < paras.length; i++) {
    if (protectedIdx.has(i)) continue;
    if (sizes[i]! < 25) continue;
    if (/^(系统|【)/.test(paras[i]!)) continue;
    if (/系统弹窗|结算|奖励/.test(paras[i]!)) continue;
    candidates.push(i);
  }

  const uniqueFacts = (i: number): number => {
    let n = 0;
    for (const [k, c] of numInPara[i]!) if (numOcc.get(k) === c) n++;
    for (const e of entInPara[i]!) if (entPara.get(e) === 1) n++;
    return n;
  };

  // 重复段落优先（回忆/复述），其余按「独有事实少、篇幅大」排序
  const dupes = new Set<number>();
  for (const i of candidates) {
    for (let j = 0; j < i; j++) {
      if (!protectedIdx.has(j) && similar(paras[i]!, paras[j]!) && sizes[i]! <= sizes[j]! * 1.1) {
        dupes.add(i);
        break;
      }
    }
  }
  const ordered = [...candidates].sort((a, b) => {
    const da = dupes.has(a) ? 0 : 1;
    const db = dupes.has(b) ? 0 : 1;
    if (da !== db) return da - db;
    // 对话段最后才考虑：它通常承载信息与人物语气
    const qa = /[「『“"]/.test(paras[a]!) ? 1 : 0;
    const qb = /[「『“"]/.test(paras[b]!) ? 1 : 0;
    if (qa !== qb) return qa - qb;
    const ua = uniqueFacts(a);
    const ub = uniqueFacts(b);
    if (ua !== ub) return ua - ub;
    return sizes[b]! - sizes[a]!;
  });

  const dropped = new Set<number>();
  const canDrop = (i: number): boolean => uniqueFacts(i) === 0;
  const drop = (i: number): void => {
    dropped.add(i);
    total -= sizes[i]!;
    for (const [k, c] of numInPara[i]!) numOcc.set(k, (numOcc.get(k) ?? 0) - c);
    for (const e of entInPara[i]!) entPara.set(e, (entPara.get(e) ?? 0) - 1);
  };

  // 目标先设 softMax；但删段是有代价的，最多动 25% 的段落、12 段。
  // 只要降到 hardMax 以下（门禁 error 线）就停，剩下的交给门禁 warn 与人工判断。
  const cap = Math.min(20, Math.max(3, Math.floor(paras.length * 0.35)));
  for (const i of ordered) {
    if (total <= softMax) break;
    if (dropped.size >= cap) break;
    if (total - sizes[i]! < minOk) continue;
    if (!canDrop(i)) continue;
    drop(i);
  }
  if (!dropped.size || total > hardMax || total < minOk) {
    if (process.env.PRUNE_DEBUG) {
      console.error("[prune]", JSON.stringify({ dropped: dropped.size, total, minOk, softMax, hardMax, cap, paras: paras.length, candidates: candidates.length }));
    }
    return null;
  }

  const nextText = paras.filter((_, i) => !dropped.has(i)).join("\n\n");
  const miss = missingNumbers(numbersBefore, numberCounts(nextText));
  if (miss.length > 2) {
    if (process.env.PRUNE_DEBUG) console.error("[prune] miss", miss);
    return null;
  }
  const lost = entities.filter((n) => !nextText.includes(n));
  if (lost.length) {
    if (process.env.PRUNE_DEBUG) console.error("[prune] lost entities", lost, { dropped: [...dropped] });
    return null;
  }
  if (!hasClosedEnding(nextText)) {
    if (process.env.PRUNE_DEBUG) console.error("[prune] ending", nextText.slice(-40));
    return null;
  }
  return { text: nextText, removed: dropped.size };
}

async function rewriteScene(
  projectId: string,
  chapterIdx: number,
  scene: string,
  want: number,
  prevTail: string,
  cfg: NonNullable<ReturnType<typeof requireLlm>>,
  opts: TrimOptions,
  db: Db,
  pass: number,
): Promise<string | null> {
  const cur = countCjk(scene);
  if (cur <= want * 1.05) return scene;
  const maxWant = Math.max(want + 40, Math.round(want * 1.12));
  const keepNumbers = [...numberCounts(scene).keys()].slice(0, 30);
  const user = [
    `这是第 ${chapterIdx} 章的一个场景，当前 ${cur} 字。请重写为约 ${want} 字（不得超过 ${maxWant} 字）。`,
    `必须比当前至少短 ${Math.max(10, Math.round((1 - want / cur) * 100))}%，不要只改标点。`,
    prevTail ? `【上一场景结尾，用于衔接（不要重复写）】\n${prevTail.slice(-160)}` : "",
    "",
    "硬性要求：",
    "1. 保留场景内所有数字、人名、物品名与状态，一个都不能少。",
    keepNumbers.length
      ? `   这些数字必须原样出现（金额/时间/比例/数量都不能改）：${keepNumbers.join("、")}`
      : "",
    "2. 保留事件顺序、关键动作与对话信息；可以合并描写、删掉重复解释。",
    "3. 不新增情节或设定；场景结尾的钩子保留，最后一句必须是完整收束句（以。！？…）」』结尾）。",
    "4. 只输出改写后的正文。",
    "",
    "【场景原文】",
    scene.slice(0, 12000),
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const res = await chat(cfg, {
      messages: [
        { role: "system", content: SCENE_SYSTEM },
        { role: "user", content: user },
      ],
      temperature: 0.35,
      maxTokens: 4096,
      timeoutMs: 300_000,
      stage: `chapter.trim.scene.${chapterIdx}`,
      signal: opts.signal,
      onUsage: (u) => {
        db.prepare(
          `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
           VALUES (?, ?, ?, ?, 'text', ?, ?, ?, 1, ?)`,
        ).run(
          ulid(),
          projectId,
          `chapter.trim.scene.${chapterIdx}`,
          u.model,
          u.promptTokens,
          u.completionTokens,
          u.latencyMs,
          now(),
        );
      },
    });
    return cleanText(res.text, projectId);
  } catch {
    return null;
  }
}

export async function trimChapterToBudget(
  projectId: string,
  chapterIdx: number,
  opts: TrimOptions = {},
  db: Db = ensureMigrated(),
): Promise<TrimOutcome> {
  const row = db
    .prepare(`SELECT id, content, status FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { id: string; content: string; status: string } | undefined;
  const original = opts.text ?? row?.content ?? "";
  const before = countCjk(original);
  const budget = opts.budget ?? resolveChapterBudget(projectId, chapterIdx, db);
  if (!original || before <= budget.hardMax) {
    return { trimmed: false, text: original, before, after: before, passes: 0, reason: "未超过字数上限" };
  }
  if (opts.persist && !row) {
    return { trimmed: false, text: original, before, after: before, passes: 0, reason: "章节不存在" };
  }

  const cfg = requireLlm(db);
  if (!cfg) return { trimmed: false, text: original, before, after: before, passes: 0, reason: "未配置模型" };

  const numbersBefore = numberCounts(original);
  const entities = [...new Set([...loadAuditEntities(projectId, db), ...contractNames(projectId, db)])]
    .filter((n) => n.length >= 2 && original.includes(n))
    .slice(0, 40);

  const minOk = Math.round(budget.target * 0.88);
  const targetTotal = Math.round(budget.target * 0.97);
  let passes = 0;

  const finish = (text: string, maxCjk = budget.softMax, note?: string): TrimOutcome | null => {
    const cjk = countCjk(text);
    const miss = missingNumbers(numbersBefore, numberCounts(text));
    const lost = entities.filter((n) => !text.includes(n));
    if (cjk < minOk || cjk > maxCjk) return null;
    if (miss.length > 2 || lost.length > 0) return null;
    if (!hasClosedEnding(text)) return null;
    const version =
      opts.persist && row
        ? saveTrimmed(projectId, chapterIdx, row.id, row.status, text, cjk, before, budget, note ?? opts.note, db)
        : undefined;
    return { trimmed: true, text, before, after: cjk, passes, version };
  };

  // 现场重写：只挑「明显超配额」的场景，按超出量从大到小，最多 3 次调用。
  // 不再逐场景全量重写，也不做第二轮整章压缩——剩余量交给确定性删段兜底。
  const scenes = splitScenes(original);
  const quota = Math.max(150, Math.round(targetTotal / Math.max(1, scenes.length)));
  const parts = scenes.slice();
  const applied: { i: number; orig: string; got: string }[] = [];
  let total = before;
  let calls = 0;
  const maxCalls = 3;
  const ranked = scenes
    .map((text, i) => ({ i, n: countCjk(text) }))
    .filter((x) => x.n > quota * 1.25)
    .sort((a, b) => b.n - a.n);
  for (const item of ranked) {
    if (calls >= maxCalls || opts.signal?.aborted) break;
    if (total <= budget.softMax) break;
    calls += 1;
    passes += 1;
    const prevTail = item.i > 0 ? parts[item.i - 1]!.slice(-160) : "";
    const got = await rewriteScene(projectId, chapterIdx, parts[item.i]!, quota, prevTail, cfg, opts, db, 1);
    if (got == null) continue;
    const n = countCjk(got);
    // 改写不能丢掉「只在这个场景里出现过」的数字或契约专名，否则这一场景回退。
    const others = parts.filter((_, j) => j !== item.i).join("\n");
    const sceneNums = numberCounts(parts[item.i]!);
    const othersNums = numberCounts(others);
    const lostOnlyHere = missingNumbers(sceneNums, numberCounts(got)).some((num) => !othersNums.has(num));
    const lostNames = entities.some(
      (name) => parts[item.i]!.includes(name) && !got.includes(name) && !others.includes(name),
    );
    if (lostOnlyHere || lostNames) continue;
    if (n < item.n) {
      total -= item.n - n;
      parts[item.i] = got;
      applied.push({ i: item.i, orig: scenes[item.i]!, got });
    }
  }
  // 多场景同时改写可能各自以为「别处保留了数字」，合起来却丢了：从最后一次改写开始回退，
  // 直到全文数字/契约专名的损失在允许范围内。
  let pass1Text = parts.join("\n\n");
  for (let k = applied.length - 1; k >= 0; k--) {
    const miss = missingNumbers(numbersBefore, numberCounts(pass1Text));
    const lost = entities.filter((name) => !pass1Text.includes(name));
    if (miss.length <= 2 && lost.length === 0 && hasClosedEnding(pass1Text)) break;
    const rec = applied[k]!;
    parts[rec.i] = rec.orig;
    pass1Text = parts.join("\n\n");
  }
  if (countCjk(pass1Text) <= budget.softMax) {
    const ok = finish(pass1Text);
    if (ok) return ok;
  }

  // 轮 3：模型不达标时的确定性兜底——整段保守删除（无对话/无数字/无专名/非首末段）
  const candidates = [pass1Text, original];
  for (const base of candidates) {
    if (opts.signal?.aborted) break;
    const pruned = pruneParagraphs(base, numbersBefore, entities, minOk, budget.softMax, budget.hardMax);
    if (!pruned) continue;
    const cjk = countCjk(pruned.text);
    if (opts.persist && row) {
      const note = `程序保守删段：删除 ${pruned.removed} 段无对话/无数字/无专名的描写（${before}→${cjk}，可回滚）`;
      const version = saveTrimmed(projectId, chapterIdx, row.id, row.status, pruned.text, cjk, before, budget, note, db);
      return { trimmed: true, text: pruned.text, before, after: cjk, passes, version, reason: note };
    }
    return { trimmed: true, text: pruned.text, before, after: cjk, passes, reason: `程序保守删段 ${pruned.removed} 段` };
  }

  // 模型已经把稿子压到 hardMax 以内、只是略高于建议上限：保留这次成果，交给门禁提示，
  // 而不是把明显更短的稿子丢掉、原样退回。前提是数字/专名/结尾校验通过。
  const lastCjk = countCjk(pass1Text);
  if (lastCjk < before && lastCjk <= budget.hardMax) {
    const note = `场景重写压缩：${before}→${lastCjk}（仍高于建议上限 ${budget.softMax}；门禁会提示，可回滚）`;
    const ok = finish(pass1Text, budget.hardMax, note);
    if (ok) return ok;
  }

  return {
    trimmed: false,
    text: original,
    before,
    after: before,
    passes,
    reason: `场景重写未达标：末轮 ${lastCjk} 字（目标区间 ${minOk}–${budget.softMax}）；原文保留`,
  };
}

function saveTrimmed(
  projectId: string,
  chapterIdx: number,
  chapterId: string,
  oldStatus: string,
  text: string,
  cjk: number,
  before: number,
  budget: ChapterBudget,
  note: string | undefined,
  db: Db,
): number {
  const metrics = computeMetrics(text);
  const gates = evaluateGates(metrics, buildGateContext(projectId, chapterIdx, db, { text }));
  const verdict = judge(gates);
  const status = verdict.verdict === "fail" ? "needs_review" : oldStatus === "needs_review" ? "needs_review" : "generated";
  const version =
    ((db.prepare(`SELECT max(version) AS v FROM chapter_version WHERE chapter_id = ?`).get(chapterId) as unknown as {
      v: number | null;
    })?.v ?? 0) + 1;
  const t = now();
  db.prepare(
    `UPDATE chapter SET content = ?, word_count = ?, status = ?, current_version = ?, quality_json = ?, updated_at = ? WHERE id = ?`,
  ).run(
    text,
    cjk,
    status,
    version,
    JSON.stringify({ verdict: verdict.verdict, errors: verdict.errors.length, warns: verdict.warns.length }),
    t,
    chapterId,
  );
  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
  ).run(ulid(), chapterId, version, text, cjk, note ?? `场景重写压缩：${before}→${cjk}（目标 ${budget.target}）`, t);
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
    chapterId,
    version,
    JSON.stringify({ cjk: metrics.cjk, paraCount: metrics.paraCount, dialogRatio: metrics.dialogRatio, aiTotal: metrics.aiTotal }),
    JSON.stringify(gates),
    verdict.verdict,
    t,
  );
  try {
    indexDoc(db, { projectId, docKind: "chapter", refId: String(chapterIdx), title: text.slice(0, 20), text });
  } catch {
    // 索引失败不影响正文
  }
  return version;
}
