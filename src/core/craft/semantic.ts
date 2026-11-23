import type { Db } from "../db/driver.ts";
import { cosine, noteEmbedFailure, resolveEmbedder } from "../llm/embed.ts";
import { genreCandidatesOf } from "./genres.ts";
import type { CraftKind } from "./store.ts";

/**
 * 知识库语义召回：焦点文本 → 向量 → 与候选条目比余弦相似度。
 *
 * 只做「召回」，不负责排序收尾：字面命中永远排在语义命中前面（见 retrieval.ts 的分层），
 * 语义只补「说法不同但讲的是同一件事」的空位。
 *
 * 没有可用的向量器时返回空数组，整条链路无声退回字面检索。
 */

/** 低于这个相似度就不算相关，宁可不补也不塞噪音 */
const MIN_SCORE = 0.35;
/** 一次最多比较多少条候选：208 条全比也不贵，但仓库可能会更大，留个上限 */
const MAX_DOCS = 200;

export interface SemanticQuery {
  stage: string;
  channel?: string;
  genre?: string;
  kinds?: CraftKind[];
  focus?: string;
}

export interface SemanticHit {
  id: string;
  score: number;
}

interface VecRow {
  doc_id: string;
  model: string;
  dim: number;
  vec: Buffer;
  updated_at: number;
}

function stageWhere(query: SemanticQuery): { where: string[]; params: (string | number)[] } {
  const where: string[] = ["d.status = 'active'"];
  const params: (string | number)[] = [];
  if (query.stage && query.stage !== "any" && query.stage !== "") {
    where.push(`(d.stage = ? OR d.stage = '' OR d.stage = 'any')`);
    params.push(query.stage);
  }
  if (query.channel) {
    where.push(`(d.channel = ? OR d.channel = '')`);
    params.push(query.channel);
  }
  const genres = genreCandidatesOf(query.genre);
  if (genres.length) {
    where.push(`(d.genre IN (${genres.map(() => "?").join(",")}) OR d.genre = '' OR d.genre = '通用')`);
    params.push(...genres);
  }
  if (query.kinds?.length) {
    where.push(`d.kind IN (${query.kinds.map(() => "?").join(",")})`);
    params.push(...query.kinds);
  }
  return { where, params };
}

function docText(r: { title: string; summary: string; body: string; tags_json: string }): string {
  return [r.title, r.summary, r.tags_json.replace(/[\[\]"]/g, " "), r.body.slice(0, 600)].join("\n");
}

function toVec(buf: Buffer, dim: number): Float32Array {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  const all = new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
  return all.subarray(0, dim);
}

/** 语义召回：返回按相似度降序的 docId（调用方自己去查文档、自己去重） */
export async function semanticRows(db: Db, query: SemanticQuery, limit: number): Promise<SemanticHit[]> {
  const focus = (query.focus ?? "").trim();
  if (focus.length < 4) return [];
  const embedder = resolveEmbedder(db);
  if (!embedder) return [];

  const { where, params } = stageWhere(query);
  const candidates = db
    .prepare(
      `SELECT d.id, d.title, d.summary, d.body, d.tags_json, d.updated_at
         FROM craft_doc d
        WHERE ${where.join(" AND ")}
        ORDER BY d.importance DESC, d.usage_count DESC, d.updated_at DESC
        LIMIT ${MAX_DOCS}`,
    )
    .all(...params) as unknown as {
    id: string;
    title: string;
    summary: string;
    body: string;
    tags_json: string;
    updated_at: number;
  }[];
  if (!candidates.length) return [];

  const cached = new Map<string, VecRow>();
  const ids = candidates.map((c) => c.id);
  const chunk = 400;
  for (let i = 0; i < ids.length; i += chunk) {
    const part = ids.slice(i, i + chunk);
    const rows = db
      .prepare(`SELECT * FROM craft_vec WHERE model = ? AND doc_id IN (${part.map(() => "?").join(",")})`)
      .all(embedder.model, ...part) as unknown as VecRow[];
    for (const r of rows) cached.set(r.doc_id, r);
  }

  const need: { id: string; text: string }[] = [];
  for (const c of candidates) {
    const hit = cached.get(c.id);
    if (!hit || hit.dim <= 0 || hit.updated_at < c.updated_at) need.push({ id: c.id, text: docText(c) });
  }
  if (need.length) {
    try {
      const vectors = await embedder.embed(need.map((n) => n.text));
      const now = Date.now();
      const stmt = db.prepare(
        `INSERT INTO craft_vec (doc_id, model, dim, vec, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(doc_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,
           vec = excluded.vec, updated_at = excluded.updated_at`,
      );
      for (let i = 0; i < need.length; i++) {
        const v = vectors[i];
        if (!v?.length) continue;
        const f = Float32Array.from(v);
        const buf = Buffer.from(f.buffer, f.byteOffset, f.byteLength);
        stmt.run(need[i].id, embedder.model, v.length, buf, now);
        cached.set(need[i].id, { doc_id: need[i].id, model: embedder.model, dim: v.length, vec: buf, updated_at: now });
      }
    } catch (err) {
      noteEmbedFailure(err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  let focusVec: number[];
  try {
    focusVec = (await embedder.embed([focus]))[0] ?? [];
  } catch (err) {
    noteEmbedFailure(err instanceof Error ? err.message : String(err));
    return [];
  }
  if (!focusVec.length) return [];

  const scored: SemanticHit[] = [];
  for (const c of candidates) {
    const hit = cached.get(c.id);
    if (!hit || hit.dim <= 0 || !hit.vec.byteLength) continue;
    const score = cosine(focusVec, toVec(hit.vec, hit.dim));
    if (score >= MIN_SCORE) scored.push({ id: c.id, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit));
}
