import { ensureMigrated } from "../migrate.ts";
import type { Db } from "./../driver.ts";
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
  patch: Partial<Pick<ProjectRow, "title" | "channel" | "genre" | "sub_genre" | "status" | "phase" | "target_chapters" | "chapter_words">>,
  db: Db = ensureMigrated(),
): void {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(", ");
  const vals = keys.map((k) => patch[k] as string | number);
  db.prepare(`UPDATE project SET ${sets}, updated_at = ? WHERE id = ?`).run(...vals, now(), id);
}

export function deleteProject(id: string, db: Db = ensureMigrated()): void {
  db.prepare(`DELETE FROM project WHERE id = ?`).run(id);
}
