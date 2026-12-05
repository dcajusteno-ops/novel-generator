import { ensureMigrated } from "../migrate.ts";
import type { Db } from "./../driver.ts";
import { tx } from "../tx.ts";
import { now, ulid } from "../../util/id.ts";

export interface ProjectRow {
  id: string;
  title: string;
  channel: string | null;
  genre: string | null;
  sub_genre: string | null;
  status: string;
  phase: string;
  target_chapters: number;
  chapter_words: number;
  world_digest: string | null;
  world_digest_v: number;
  bible_digest: string | null;
  /** 参考样书（style_sample.id）；null = 不参考 */
  style_sample_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface CreateProjectInput {
  title?: string;
  channel?: string;
  genre?: string;
  subGenre?: string;
  targetChapters?: number;
  chapterWords?: number;
}

export function createProject(input: CreateProjectInput = {}, db: Db = ensureMigrated()): ProjectRow {
  const id = ulid();
  const t = now();
  db.prepare(
    `INSERT INTO project
      (id, title, channel, genre, sub_genre, status, phase,
       target_chapters, chapter_words, world_digest_v, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'setup', 'setup', ?, ?, 0, ?, ?)`,
  ).run(
    id,
    input.title ?? "未命名作品",
    input.channel ?? null,
    input.genre ?? null,
    input.subGenre ?? null,
    input.targetChapters ?? 60,
    input.chapterWords ?? 2300,
    t,
    t,
  );
  return getProject(id, db)!;
}

export function getProject(id: string, db: Db = ensureMigrated()): ProjectRow | null {
  const row = db.prepare(`SELECT * FROM project WHERE id = ?`).get(id) as unknown as
    | ProjectRow
    | undefined;
  return row ?? null;
}

export function listProjects(db: Db = ensureMigrated()): ProjectRow[] {
  return db
    .prepare(`SELECT * FROM project ORDER BY updated_at DESC`)
    .all() as unknown as ProjectRow[];
}

export function touchProject(id: string, db: Db = ensureMigrated()): void {
  db.prepare(`UPDATE project SET updated_at = ? WHERE id = ?`).run(now(), id);
}

export function patchProject(
  id: string,
  patch: Partial<
    Pick<
      ProjectRow,
      | "title"
      | "channel"
      | "genre"
      | "sub_genre"
      | "status"
      | "phase"
      | "target_chapters"
      | "chapter_words"
      | "style_sample_id"
    >
  >,
  db: Db = ensureMigrated(),
): void {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(", ");
  const vals = keys.map((k) => patch[k] as string | number);
  db.prepare(`UPDATE project SET ${sets}, updated_at = ? WHERE id = ?`).run(...vals, now(), id);
}

export function deleteProject(id: string, db: Db = ensureMigrated()): void {
  tx(db, () => {
    // 关联的配置项与取消标记不能留在库里，否则同名/同 id 残留会干扰新任务
    const tasks = db
      .prepare(`SELECT id FROM generation_task WHERE project_id = ?`)
      .all(id) as unknown as { id: string }[];
    for (const key of [`audit_report:${id}`, `audit_ignored:${id}`, `writing_goal:${id}`]) {
      db.prepare(`DELETE FROM app_config WHERE key = ?`).run(key);
    }
    for (const t of tasks) db.prepare(`DELETE FROM app_config WHERE key = ?`).run(`job_cancel:${t.id}`);
    db.prepare(`DELETE FROM project WHERE id = ?`).run(id);
    // 进程被杀会留下永远没有任务读取的孤儿取消标记，顺手清掉
    db.prepare(
      `DELETE FROM app_config
        WHERE key LIKE 'job_cancel:%'
          AND substr(key, 12) NOT IN (SELECT id FROM generation_task)`,
    ).run();
  });
}
