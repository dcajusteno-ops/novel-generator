import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now } from "../util/id.ts";
import { BUILTIN_RECIPES } from "./builtin.ts";

/** 幂等灌入内置配方。内置配方 id 固定，改了内容会覆盖。 */
export function seedRecipes(db: Db = ensureMigrated()): number {
  const stmt = db.prepare(
    `INSERT INTO genre_recipe (id, channel, genre, sub_genre, label, why, payload_json, builtin, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET
       channel = excluded.channel,
       genre = excluded.genre,
       sub_genre = excluded.sub_genre,
       label = excluded.label,
       why = excluded.why,
       payload_json = excluded.payload_json`,
  );
  const t = now();
  for (const r of BUILTIN_RECIPES) {
    stmt.run(r.id, r.channel, r.genre, r.subGenre, r.label, r.why, JSON.stringify(r), t);
  }
  return BUILTIN_RECIPES.length;
}

export interface RecipeRow {
  id: string;
  channel: string;
  genre: string;
  sub_genre: string;
  label: string;
  why: string;
  payload_json: string;
  builtin: number;
}

export function listRecipes(
  db: Db = ensureMigrated(),
  filter: { channel?: string; genre?: string } = {},
): RecipeRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.channel) {
    where.push("channel = ?");
    args.push(filter.channel);
  }
  if (filter.genre) {
    where.push("genre = ?");
    args.push(filter.genre);
  }
  const sql = `SELECT * FROM genre_recipe ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY builtin DESC, channel, genre`;
  return db.prepare(sql).all(...args) as unknown as RecipeRow[];
}

export function getRecipe(id: string, db: Db = ensureMigrated()): RecipeRow | null {
  const row = db.prepare(`SELECT * FROM genre_recipe WHERE id = ?`).get(id) as unknown as
    | RecipeRow
    | undefined;
  return row ?? null;
}
