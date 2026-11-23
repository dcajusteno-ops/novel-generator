import type { Db } from "./driver.ts";
import { now } from "../util/id.ts";
/**
 * 中文 FTS5 方案：bigram 预分词。
 *
 * 为什么必须这么做：SQLite 的 unicode61 分词器把连续汉字当成**一个 token**，
 * 实测 `MATCH '"重生"'` 对「重生之我在修仙世界当剑修」返回 0 条；trigram 又只支持 ≥3 字查询。
 * 预分词后写入「单字 + 相邻二元组」，查询侧只用二元组，即可正确命中任意 ≥2 字中文词。
 *
 * 代价：索引文本约为原文 3 倍，60 章 15 万字 → 索引约 45 万字，完全可接受。
 */

const RUN_RE = /(\p{Script=Han}+)|([\p{L}\p{N}]+)/gu;

/** 索引侧：单字 + bigram + 拉丁词 */
export function bigramTokens(input: string): string[] {
  const s = input.normalize("NFKC").toLowerCase();
  const out: string[] = [];
  RUN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RUN_RE.exec(s)) !== null) {
    const han = m[1];
    if (han) {
      for (let i = 0; i < han.length; i++) out.push(han[i]);
      for (let i = 0; i < han.length - 1; i++) out.push(han[i] + han[i + 1]);
    } else if (m[2]) {
      out.push(m[2]);
    }
  }
  return out;
}

export function toIndexText(input: string): string {
  return bigramTokens(input).join(" ");
}

/** 查询侧：只用 bigram + 拉丁词，避免单字拉低精度 */
export function toMatchQuery(input: string): string {
  const s = input.normalize("NFKC").toLowerCase();
  const parts: string[] = [];
  RUN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RUN_RE.exec(s)) !== null) {
    const han = m[1];
    if (han) {
      if (han.length === 1) parts.push(han);
      else for (let i = 0; i < han.length - 1; i++) parts.push(han[i] + han[i + 1]);
    } else if (m[2]) {
      parts.push(m[2]);
    }
  }
  if (parts.length === 0) return "";
  return parts.map((p) => `"${p.replace(/"/g, '""')}"`).join(" AND ");
}

export type DocKind =
  | "setting"
  | "character"
  | "chapter"
  | "summary"
  | "outline"
  | "canon"
  | "note"
  | "knowledge";

export function indexDoc(
  db: Db,
  doc: { projectId: string; docKind: DocKind; refId: string; title?: string; text: string },
): void {
  const t = now();
  db.prepare(
    `INSERT INTO search_doc (project_id, doc_kind, ref_id, title, bigram_text, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, doc_kind, ref_id) DO UPDATE SET
       title = excluded.title,
       bigram_text = excluded.bigram_text,
       updated_at = excluded.updated_at`,
  ).run(doc.projectId, doc.docKind, doc.refId, doc.title ?? "", toIndexText(doc.text), t);
}

export function removeDoc(db: Db, projectId: string, docKind: DocKind, refId: string): void {
  db.prepare(`DELETE FROM search_doc WHERE project_id = ? AND doc_kind = ? AND ref_id = ?`).run(
    projectId,
    docKind,
    refId,
  );
}

export interface SearchHit {
  docKind: string;
  refId: string;
  title: string;
  score: number;
}

export function searchDocs(
  db: Db,
  projectId: string,
  query: string,
  limit = 12,
): SearchHit[] {
  const match = toMatchQuery(query);
  if (!match) return [];
  const rows = db
    .prepare(
      `SELECT d.doc_kind AS docKind, d.ref_id AS refId, d.title AS title,
              bm25(search_fts) AS score
         FROM search_fts
         JOIN search_doc d ON d.rowid = search_fts.rowid
        WHERE search_fts MATCH ? AND d.project_id = ?
        ORDER BY score ASC
        LIMIT ?`,
    )
    .all(match, projectId, limit) as unknown as SearchHit[];
  return rows;
}

/** 调试用：返回命中的 token，便于向用户解释"为什么搜到了" */
export function explainQuery(query: string): string[] {
  return toMatchQuery(query).split(" AND ").map((s) => s.replace(/^"|"$/g, ""));
}
