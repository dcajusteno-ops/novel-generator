import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chat } from "../llm/client.ts";

/**
 * 章节标题的清洗与重构。
 *
 * 历史问题：生成章节时标题直接用章纲目标 `goal.slice(0, 20)`，于是标题长成
 * 「林晚策反老周拿到分化令伪造签名的证据，触」——一句话被硬切在中间，
 * 既不像标题，又没法改。这里给两条路：
 * - `cleanChapterTitle`：确定性的清洗（去编号、去括号、在标点处收口、超长加省略号），
 *   新建章节、手机书、界面兜底显示都用它；
 * - `retitleChapter`：优先让模型按正文起一个 4–14 字的短标题，模型没配就退回清洗结果。
 */

const SENTENCE_END = /[。！？!?；;]/u;
const CLAUSE_END = /[，,：:]/u;
const CHAPTER_PREFIX = /^第[0-9零〇一二三四五六七八九十百千两]+[章回节卷][\s:：、.．-]*/u;
const LEADING_PUNCT = /^[\s"'“”‘’《》【】\[\]（）()\-—…·]+/u;
const TRAILING_PUNCT = /[\s"'“”‘’《》【】\[\]（）()\-—…·，,、：:。]+$/u;

/** 去掉括号里的补充说明（最多 24 字，避免误伤长括号） */
function stripBrackets(input: string): string {
  return input.replace(/[（(][^（）()]{0,24}[）)]/gu, " ").replace(/\s+/g, " ").trim();
}

/**
 * 把「章纲目标 / 旧标题」清洗成一句像标题的话。
 * 不保证短（调用方决定是否再截断），只保证不在半句话中间断掉。
 */
export function cleanChapterTitle(raw: string, maxLen = 26): string {
  let s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  s = s.replace(CHAPTER_PREFIX, "").replace(LEADING_PUNCT, "").trim();
  s = stripBrackets(s);
  if (!s) return "";

  // 先收口到第一句
  const sentence = s.search(SENTENCE_END);
  if (sentence > 3) s = s.slice(0, sentence);

  // 再到第一个分句：标题只要前半句就够（顿号「、」不断，否则会切出「引入有身份」这种半截话）
  const clause = s.search(CLAUSE_END);
  if (clause >= 8) s = s.slice(0, clause);

  s = s.replace(TRAILING_PUNCT, "").trim();
  if (!s) return "";
  // 切完太短就退回没切过的整句（例如「引入有身份、有资源的对手宗门长老」）
  if (s.length < 6) {
    const original = String(raw ?? "").replace(/\s+/g, " ").trim()
      .replace(CHAPTER_PREFIX, "").replace(LEADING_PUNCT, "");
    const cleaned = stripBrackets(original).replace(TRAILING_PUNCT, "").trim();
    if (cleaned.length > s.length) s = cleaned;
  }

  if (s.length <= maxLen) return s;
  // 超长：优先在最近的「的/了/在/把」等虚词后断开，实在没有就硬切加省略号
  const head = s.slice(0, maxLen);
  const softCut = Math.max(head.lastIndexOf("的"), head.lastIndexOf("了"), head.lastIndexOf("后"), head.lastIndexOf("时"));
  // 只在断点足够靠后时按虚词断，否则宁可硬切，避免切出「林霄利用巡查任务获取内门药…」这种半截
  if (softCut >= 12) return head.slice(0, softCut).replace(TRAILING_PUNCT, "");
  return `${head.slice(0, maxLen - 1)}…`;
}

/**
 * 正文兜底：取第一句人话当标题（跳过以引号开头的纯对话）。
 * 只在前面的清洗结果为空时用。
 */
export function titleFromContent(content: string, maxLen = 16): string {
  const paragraphs = String(content ?? "")
    .split(/\n+/u)
    .map((p) => p.replace(/^[\s　]+|[\s　]+$/gu, ""))
    .filter((p) => p.length >= 6);
  for (const p of paragraphs) {
    if (/^["“'‘]/u.test(p)) continue;
    const cut = p.search(SENTENCE_END);
    const sentence = cut > 3 ? p.slice(0, cut) : p;
    const title = cleanChapterTitle(sentence, maxLen);
    if (title.length >= 4) return title;
  }
  return "";
}

export interface RetitleResult {
  chapterIdx: number;
  title: string;
  previous: string;
  usedModel: boolean;
  /** 模型没配或失败时说明原因，界面可以提示「已按规则清洗」 */
  note?: string;
}

export type RetitleMode = "auto" | "clean" | "model";

interface RetitleOptions {
  db?: Db;
  mode?: RetitleMode;
  maxLen?: number;
}

function sanitizeModelTitle(raw: string, maxLen: number): string {
  let s = String(raw ?? "").trim();
  s = s.split(/\n/u)[0] ?? "";
  s = s.replace(/^标题[\s:：]*/u, "");
  s = s.replace(CHAPTER_PREFIX, "");
  s = s.replace(LEADING_PUNCT, "").replace(TRAILING_PUNCT, "").trim();
  s = stripBrackets(s);
  if (s.length > maxLen) {
    const clause = s.search(CLAUSE_END);
    s = clause > 3 ? s.slice(0, clause) : s.slice(0, maxLen);
    s = s.replace(TRAILING_PUNCT, "").trim();
  }
  return s;
}

async function modelTitle(projectId: string, chapterIdx: number, goal: string, content: string, maxLen: number): Promise<string | null> {
  const cfg = requireLlm();
  // 开头 900 字足够判断这一章叫什么；截得越短，模型出话越快
  const excerpt = content.slice(0, 900);
  const res = await chat(cfg, {
    messages: [
      {
        role: "system",
        content:
          "你是中文网文编辑，负责给章节起标题。规则：4–14 个汉字，像章节名（可用动宾短语或意象），不要「第X章」，不要引号书名号，不要句号逗号，不要解释，不要重复章纲原句，只输出标题本身。",
      },
      {
        role: "user",
        content: [
          goal ? `本章章纲目标：${goal.slice(0, 300)}` : "",
          "本章正文开头：",
          excerpt,
          "",
          `请给出一个不超过 ${maxLen} 字的标题。`,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ],
    temperature: 0.7,
    maxTokens: 36,
    timeoutMs: 60_000,
    stage: `chapter.title.${chapterIdx}`,
  });
  const title = sanitizeModelTitle(res.text, maxLen);
  return title.length >= 2 ? title : null;
}

/** 重构单章标题：auto = 有模型用模型，没有就清洗。 */
export async function retitleChapter(projectId: string, chapterIdx: number, opts: RetitleOptions = {}): Promise<RetitleResult> {
  const db = opts.db ?? ensureMigrated();
  const mode = opts.mode ?? "auto";
  // 模型标题要短（4–14 字），规则清洗可以长一点（26 字），两者分开
  const ruleMaxLen = opts.maxLen ?? 26;
  const modelMaxLen = Math.min(14, ruleMaxLen);

  const ch = db
    .prepare(`SELECT title, content, word_count FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { title: string; content: string; word_count: number } | undefined;
  if (!ch) {
    throw new Error(`第 ${chapterIdx} 章还没有正文，先写正文再重构标题`);
  }
  const oc = db
    .prepare(`SELECT goal FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as { goal: string } | undefined;
  const goal = String(oc?.goal ?? "");
  const previous = String(ch.title ?? "");

  let title = "";
  let usedModel = false;
  let note: string | undefined;

  if (mode !== "clean") {
    try {
      const fromModel = await modelTitle(projectId, chapterIdx, goal, String(ch.content ?? ""), modelMaxLen);
      if (fromModel) {
        title = fromModel;
        usedModel = true;
      } else {
        note = "模型没给出可用标题";
      }
    } catch (err) {
      note = mode === "model" ? `模型调用失败：${(err as Error).message}` : "模型未配置";
    }
  }

  if (!title) {
    title = cleanChapterTitle(goal || previous, ruleMaxLen) || titleFromContent(String(ch.content ?? ""), ruleMaxLen);
  }
  if (!title) {
    throw new Error("这一章没有可用作标题的正文或章纲，无法重构");
  }

  db.prepare(`UPDATE chapter SET title = ?, updated_at = ? WHERE project_id = ? AND chapter_idx = ?`).run(
    title,
    now(),
    projectId,
    chapterIdx,
  );

  return { chapterIdx, title, previous, usedModel, note };
}

export interface RetitleBatchResult {
  results: RetitleResult[];
  failed: { chapterIdx: number; error: string }[];
  /** 下一次从这里继续（已经处理到哪一章） */
  next: number;
  /** 这个项目还有没有没处理的章 */
  done: boolean;
}

/**
 * 批量重构标题：从 `from` 开始按章递增，跳过没有正文的章，只处理 `limit` 章。
 * 界面点一次处理一批、再点继续，避免一次请求跑几十分钟被浏览器/网关掐断。
 */
export async function retitleRange(
  projectId: string,
  opts: { db?: Db; mode?: RetitleMode; from?: number; to?: number; limit?: number } = {},
): Promise<RetitleBatchResult> {
  const db = opts.db ?? ensureMigrated();
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 60));
  const rows = db
    .prepare(
      `SELECT chapter_idx FROM chapter WHERE project_id = ? AND word_count > 0
         AND chapter_idx >= ? AND chapter_idx <= ?
       ORDER BY chapter_idx`,
    )
    .all(projectId, opts.from ?? 1, opts.to ?? Number.MAX_SAFE_INTEGER) as unknown as { chapter_idx: number }[];
  const idxs = rows.map((r) => r.chapter_idx);
  const start = idxs.findIndex((i) => i >= (opts.from ?? 1));
  const slice = start < 0 ? [] : idxs.slice(start, start + limit);
  const results: RetitleResult[] = [];
  const failed: { chapterIdx: number; error: string }[] = [];
  // 模型路径是纯网络等待，一起发四到六路能快好几倍；规则清洗很快，串行就够
  const concurrency = (opts.mode ?? "auto") === "clean" ? 1 : 6;
  const bucket: (RetitleResult | { chapterIdx: number; error: string })[] = new Array(slice.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, slice.length) }, async () => {
    while (true) {
      const slot = cursor;
      cursor += 1;
      if (slot >= slice.length) return;
      const idx = slice[slot]!;
      try {
        bucket[slot] = await retitleChapter(projectId, idx, { db, mode: opts.mode });
      } catch (err) {
        bucket[slot] = { chapterIdx: idx, error: (err as Error).message };
      }
    }
  });
  await Promise.all(workers);
  for (const row of bucket) {
    if (!row) continue;
    if ("error" in row) failed.push(row);
    else results.push(row);
  }
  const processed = slice.length ? slice[slice.length - 1] : (opts.from ?? 1) - 1;
  const hasMore = start < 0 ? false : start + slice.length < idxs.length;
  return { results, failed, next: processed + 1, done: !hasMore };
}
