import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { chatStream, type ChatMessage } from "../llm/client.ts";
import { countCjk } from "../quality/metrics.ts";
import { cleanChapterText } from "../chapters/write.ts";
import { getProtagonistName } from "../db/repos/brief.ts";
import { genreContract } from "../recipes/context.ts";
import type { JobProgress } from "../jobs/runner.ts";

export interface ExtraItem {
  id: string;
  title: string;
  theme: string;
  wordCount: number;
  status: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExtraDetail extends ExtraItem {
  content: string;
}

export function listExtras(projectId: string, db: Db = ensureMigrated()): ExtraItem[] {
  const rows = db
    .prepare(
      `SELECT id, title, theme, word_count, status, created_at, updated_at
         FROM extra_chapter WHERE project_id = ? ORDER BY created_at DESC`,
    )
    .all(projectId) as unknown as {
    id: string;
    title: string;
    theme: string;
    word_count: number;
    status: string;
    created_at: number;
    updated_at: number;
  }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    theme: r.theme,
    wordCount: r.word_count,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export function getExtra(projectId: string, extraId: string, db: Db = ensureMigrated()): ExtraDetail | null {
  const row = db
    .prepare(
      `SELECT id, title, theme, word_count, status, content, created_at, updated_at
         FROM extra_chapter WHERE project_id = ? AND id = ?`,
    )
    .get(projectId, extraId) as unknown as
    | {
        id: string;
        title: string;
        theme: string;
        word_count: number;
        status: string;
        content: string;
        created_at: number;
        updated_at: number;
      }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    theme: row.theme,
    wordCount: row.word_count,
    status: row.status,
    content: row.content,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function deleteExtra(projectId: string, extraId: string, db: Db = ensureMigrated()): boolean {
  const r = db.prepare(`DELETE FROM extra_chapter WHERE project_id = ? AND id = ?`).run(projectId, extraId);
  return Number(r.changes) > 0;
}

export interface GenerateExtraOptions {
  title?: string;
  theme: string;
  wordCount?: number;
}

export interface ExtraContext {
  setProgress: (p: JobProgress) => void;
  setLiveText: (text: string) => void;
  signal: AbortSignal;
}

/**
 * 生成一篇番外：沿用主线世界观与人物声音，但不改动主线章节、卷纲和字数统计。
 */
export async function generateExtra(
  projectId: string,
  opts: GenerateExtraOptions,
  ctx: ExtraContext,
  db: Db = ensureMigrated(),
): Promise<{ id: string; title: string; wordCount: number }> {
  const theme = (opts.theme ?? "").trim();
  if (theme.length < 4) throw new Error("番外主题太短，至少写 4 个字");
  const words = Math.max(800, Math.min(8000, Math.floor(Number(opts.wordCount ?? 2000))));

  const project = db.prepare(`SELECT title, channel, genre FROM project WHERE id = ?`).get(projectId) as unknown as
    | { title: string; channel: string | null; genre: string | null }
    | undefined;
  if (!project) throw new Error("项目不存在");

  const cfg = requireLlm(db);
  const protagonist = getProtagonistName(projectId, db);
  const book = db
    .prepare(`SELECT logline, theme, ending FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as { logline: string; theme: string; ending: string } | undefined;
  const characters = db
    .prepare(
      `SELECT name, role FROM character WHERE project_id = ?
        ORDER BY CASE role WHEN 'protagonist' THEN 0 WHEN 'deuteragonist' THEN 1 WHEN 'antagonist' THEN 2 ELSE 3 END
        LIMIT 8`,
    )
    .all(projectId) as unknown as { name: string; role: string }[];
  const recent = db
    .prepare(
      `SELECT chapter_idx, l1 FROM chapter_summary WHERE project_id = ?
        ORDER BY chapter_idx DESC LIMIT 8`,
    )
    .all(projectId) as unknown as { chapter_idx: number; l1: string }[];
  const contract = genreContract(projectId, db);

  const system = [
    "你是这本书的外传作者，正在写一篇独立的番外。",
    "只输出番外正文，不要标题，不要写「番外」字样，不要解释创作思路。",
    "",
    "【硬规则】",
    "1. 与主线同一世界观、同一人物声音；人物姓名、称谓、能力表现必须与主线一致。",
    "2. 不改变主线结局，不提前揭晓主线尚未揭晓的谜底，不推翻既定设定。",
    "3. 不引入新的核心设定；临时配角用完即走。",
    `4. 篇幅约 ${words} 字，分 3–6 个自然场景，结尾要有独立的情绪收束，不要留主线式强钩子。`,
    "5. 承接已写正文的事实，不得与近期主线进展冲突。",
    "",
    "【题材契约】",
    contract,
  ].join("\n");

  const user = [
    `书名：${project.title}`,
    project.channel || project.genre ? `频道/题材：${project.channel ?? ""} · ${project.genre ?? ""}` : "",
    protagonist ? `主角：${protagonist}（必须原样使用）` : "",
    book ? `主线一句话：${book.logline}` : "",
    book ? `主线主题：${book.theme}` : "",
    book ? `主线结局方向：${book.ending}` : "",
    characters.length ? `可用人物：${characters.map((c) => c.name).join("、")}` : "",
    "",
    recent.length
      ? ["【近期主线进展】", ...recent.reverse().map((r) => `第${r.chapter_idx}章：${r.l1}`)].join("\n")
      : "",
    "",
    `【本篇番外主题】${theme}`,
    opts.title?.trim() ? `【暂定标题】${opts.title.trim()}（只作参考，不要写进正文）` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];

  let full = "";
  ctx.setProgress({ message: "正在写番外…", chars: 0 });
  const res = await chatStream(
    cfg,
    {
      messages,
      temperature: 0.9,
      maxTokens: Math.min(8192, Math.max(1600, Math.ceil(words * 1.8))),
      timeoutMs: 600_000,
      stage: "extra.write",
      signal: ctx.signal,
      onUsage: (u) => {
        db.prepare(
          `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
           VALUES (?, ?, 'extra.write', ?, 'stream', ?, ?, ?, 1, ?)`,
        ).run(ulid(), projectId, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
      },
    },
    (_delta, acc) => {
      full = acc;
      ctx.setLiveText(acc);
      ctx.setProgress({ message: "正在写番外…", chars: acc.length });
    },
  );
  full = full || res.text;

  const content = cleanChapterText(full, projectId);
  const wordCount = countCjk(content);
  if (wordCount < 200) throw new Error("番外生成失败：模型没有返回足够的内容");

  const t = now();
  const id = ulid();
  const title = opts.title?.trim() || theme.slice(0, 16);
  db.prepare(
    `INSERT INTO extra_chapter (id, project_id, title, theme, content, word_count, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'generated', ?, ?)`,
  ).run(id, projectId, title, theme, content, wordCount, t, t);

  ctx.setProgress({ message: `番外完成：${title}（${wordCount} 字）`, chars: wordCount });
  return { id, title, wordCount };
}
