import path from "node:path";

export const ROOT = process.env.NOVEL_ROOT ?? process.cwd();

export const DATA_DIR = process.env.NOVEL_DATA_DIR ?? path.join(ROOT, "data");

export const DB_PATH = process.env.NOVEL_DB ?? path.join(DATA_DIR, "novel.db");

export const SCHEMA_PATH = path.join(ROOT, "src", "core", "db", "schema.sql");

export const SKILLS_DIR = path.join(ROOT, "src", "core", "skills");
