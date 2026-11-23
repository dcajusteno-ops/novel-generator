import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { toMatchQuery } from "../db/fts.ts";
import { CRAFT_KIND_LABELS, craftGist, touchCraftUsage, type CraftDoc, type CraftKind } from "./store.ts";
import { genreCandidatesOf } from "./genres.ts";
import { expandFocusTerms } from "./synonyms.ts";
import { semanticRows } from "./semantic.ts";
import { rerankCraft } from "./rerank.ts";

/**
 * 知识库检索与注入。
 *
 * 检索策略（从准到宽，任何一步都不把整库塞进 prompt）：
 * 1. 焦点匹配：用「本章章纲 / 本卷目标 / 立项题材」做 bigram FTS，取最相关的几条；
 * 2. 阶段匹配：只取适用于当前阶段的文档（stage 为空 / any 视为通用）；
 * 3. 兜底：焦点没有命中时，按重要度 + 历史使用次数取几条通用方法论，保证 prompt 里永远有可用参考；
 * 4. 频道 / 题材能收窄就收窄，收窄后不足再放宽，避免「题材写得太细反而一条都没有」。
 *
 * 注入只给标题 + 一句摘要（craftGist），正文留在库里，不挤占正文 token 预算。
 */

/** 摘要常常以标题开头（播种/导入的正文第一节就是标题），去掉重复部分，省字也更像一句话 */
function trimTitlePrefix(gist: string, title: string): string {
  if (!gist || !title) return gist;
  const head = gist.slice(0, title.length);
  if (head !== title) return gist;
  return gist.slice(title.length).replace(/^[\s:：、，,。.·—-]+/, "");
}

export interface CraftQuery {
  stage: string;
  channel?: string;
  genre?: string;
  focus?: string;
  kinds?: CraftKind[];
  limit?: number;
}

export interface CraftHitView {
  doc: CraftDoc;
  score: number;
}

interface HitRow {
  id: string;
  kind: string;
  title: string;
  summary: string;
  body: string;
  tags_json: string;
  channel: string;
  genre: string;
  stage: string;
  source: string;
  source_ref: string;
  status: string;
  importance: number;
  locked: number;
  usage_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  score?: number;
}

function toDoc(r: HitRow): CraftDoc {
  return {
    id: r.id,
    kind: r.kind as CraftKind,
    title: r.title,
    summary: r.summary,
    body: r.body,
    tags: (() => {
      try {
        return JSON.parse(r.tags_json) as string[];
      } catch {
        return [];
      }
    })(),
    channel: r.channel,
    genre: r.genre,
    stage: r.stage,
    source: r.source as CraftDoc["source"],
    sourceRef: r.source_ref,
    status: r.status as CraftDoc["status"],
    importance: r.importance,
    locked: r.locked === 1,
    usageCount: r.usage_count,
    lastUsedAt: r.last_used_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const STAGE_FILTER = `(d.stage = ? OR d.stage = '' OR d.stage = 'any')`;

/**
 * 题材条件：命中「原文题材 / 家族 / 通用」即算相关。
 * 项目 genre 常常和条目标注写法不同（「玄幻」vs「传统玄幻」），只做等值比较会永远命不中。
 */
function genreWhere(query: CraftQuery, enabled: boolean): { sql: string; params: string[] } {
  if (!enabled) return { sql: "", params: [] };
  const candidates = genreCandidatesOf(query.genre);
  if (!candidates.length) return { sql: "", params: [] };
  const holes = candidates.map(() => "?").join(",");
  return { sql: `(d.genre IN (${holes}) OR d.genre = '' OR d.genre = '通用')`, params: candidates };
}

function kindClause(kinds: CraftKind[] | undefined): { sql: string; params: string[] } {
  if (!kinds?.length) return { sql: "", params: [] };
  return { sql: ` AND d.kind IN (${kinds.map(() => "?").join(",")})`, params: kinds };
}

function strictRows(
  db: Db,
  match: string,
  query: CraftQuery,
  limit: number,
  opts: { channel: boolean; genre: boolean; stage?: boolean },
): HitRow[] {
  const k = kindClause(query.kinds);
  const where: string[] = ["craft_fts MATCH ?", "d.status = 'active'"];
  const params: (string | number)[] = [match];
  if (opts.stage !== false && query.stage && query.stage !== "any" && query.stage !== "") {
    where.push(STAGE_FILTER);
    params.push(query.stage);
  }
  if (opts.channel && query.channel) {
    where.push("(d.channel = ? OR d.channel = '')");
    params.push(query.channel);
  }
  if (opts.genre) {
    const g = genreWhere(query, true);
    if (g.sql) {
      where.push(g.sql);
      params.push(...g.params);
    }
  }
  return db
    .prepare(
      `SELECT d.*, bm25(craft_fts) AS score
         FROM craft_fts JOIN craft_doc d ON d.rowid = craft_fts.rowid
        WHERE ${where.join(" AND ")}${k.sql}
        ORDER BY score ASC,
          CASE d.kind WHEN 'methodology' THEN 0 WHEN 'case' THEN 1 WHEN 'fragment' THEN 2
                      WHEN 'asset' THEN 3 ELSE 4 END
        LIMIT ?`,
    )
    .all(...params, ...k.params, limit) as unknown as HitRow[];
}

function fallbackRows(db: Db, query: CraftQuery, limit: number): HitRow[] {
  const k = kindClause(query.kinds);
  const where: string[] = ["d.status = 'active'"];
  const params: (string | number)[] = [];
  if (query.stage && query.stage !== "any" && query.stage !== "") {
    where.push(STAGE_FILTER);
    params.push(query.stage);
  }
  if (query.channel) {
    where.push("(d.channel = ? OR d.channel = '')");
    params.push(query.channel);
  }
  const g = genreWhere(query, true);
  if (g.sql) {
    where.push(g.sql);
    params.push(...g.params);
  }
  // 阶段贴合度 > 题材贴合度 > 类型价值 > 重要度 > 历史使用 > 新旧：
  // 兜底也要先给当前阶段能用的方法论，其次优先给「这本书的题材」专属的，再退到通用条目。
  const stage = query.stage && query.stage !== "any" ? query.stage : "";
  const rows = db
    .prepare(
      `SELECT d.* FROM craft_doc d
        WHERE ${where.join(" AND ")}${k.sql}
        ORDER BY
          CASE WHEN ? <> '' AND ? <> 'any' AND d.stage = ? THEN 0 ELSE 1 END,
          CASE WHEN d.genre <> '' AND d.genre <> '通用' THEN 0 ELSE 1 END,
          CASE d.kind WHEN 'methodology' THEN 0 WHEN 'case' THEN 1 WHEN 'fragment' THEN 2
                      WHEN 'asset' THEN 3 ELSE 4 END,
          d.importance DESC, d.usage_count DESC, d.updated_at DESC
        LIMIT ?`,
    )
    .all(...params, ...k.params, stage, stage, stage, limit) as unknown as HitRow[];
  if (rows.length) return rows;
  // 放松到全部阶段与题材，防止「阶段标错一条都没有」；频道不放松——
  // 女频项目拿到男频专属方法论比拿不到更糟。
  const relaxWhere: string[] = ["d.status = 'active'"];
  const relaxParams: (string | number)[] = [];
  if (query.channel) {
    relaxWhere.push("(d.channel = ? OR d.channel = '')");
    relaxParams.push(query.channel);
  }
  return db
    .prepare(
      `SELECT d.* FROM craft_doc d WHERE ${relaxWhere.join(" AND ")}${k.sql}
        ORDER BY d.importance DESC, d.usage_count DESC, d.updated_at DESC LIMIT ?`,
    )
    .all(...relaxParams, ...k.params, Math.min(limit, 3)) as unknown as HitRow[];
}

/**
 * 兜底时至少带一个具体案例：焦点没命中、候选全是通用方法论时，
 * 用一条同阶段 / 同频道的拆书案例换掉最后一条，避免注入永远是「正确的废话」。
 */
function stickyCaseRow(db: Db, query: CraftQuery): HitRow | null {
  const k = kindClause(["case"]);
  const where: string[] = ["d.status = 'active'"];
  const params: (string | number)[] = [];
  if (query.stage && query.stage !== "any" && query.stage !== "") {
    where.push(STAGE_FILTER);
    params.push(query.stage);
  }
  if (query.channel) {
    where.push("(d.channel = ? OR d.channel = '')");
    params.push(query.channel);
  }
  const gc = genreWhere(query, true);
  if (gc.sql) {
    where.push(gc.sql);
    params.push(...gc.params);
  }
  const row = db
    .prepare(
      `SELECT d.* FROM craft_doc d
        WHERE ${where.join(" AND ")}${k.sql}
        ORDER BY d.importance DESC, d.usage_count DESC, d.updated_at DESC
        LIMIT 1`,
    )
    .get(...params, ...k.params) as unknown as HitRow | undefined;
  return row ?? null;
}

/**
 * 焦点扩展：字面 bigram + 同义组说法，用 OR 拼成一条 FTS 查询。
 * 「打脸」这种词在库里常写成「羞辱 / 反杀」，不扩展就永远命中不了。
 */
function expandedMatch(focus: string): { base: string; match: string; terms: string[] } {
  const base = toMatchQuery(focus);
  const terms = expandFocusTerms(focus);
  const parts = [base];
  for (const t of terms) {
    const m = toMatchQuery(t);
    if (m && !parts.includes(m)) parts.push(m);
  }
  return { base, match: parts.filter(Boolean).join(" OR "), terms };
}

/** 标签命中：条目的 tags_json 里有同义说法也算相关（标签是人手写的关键词，比正文更稳） */
function tagRows(db: Db, query: CraftQuery, terms: string[], limit: number): HitRow[] {
  if (!terms.length) return [];
  const k = kindClause(query.kinds);
  const where: string[] = ["d.status = 'active'"];
  const params: (string | number)[] = [];
  if (query.stage && query.stage !== "any" && query.stage !== "") {
    where.push(STAGE_FILTER);
    params.push(query.stage);
  }
  if (query.channel) {
    where.push("(d.channel = ? OR d.channel = '')");
    params.push(query.channel);
  }
  const g = genreWhere(query, true);
  if (g.sql) {
    where.push(g.sql);
    params.push(...g.params);
  }
  const tagClause = terms.map(() => "d.tags_json LIKE ?").join(" OR ");
  return db
    .prepare(
      `SELECT d.* FROM craft_doc d
        WHERE ${where.join(" AND ")} AND (${tagClause})${k.sql}
        ORDER BY d.importance DESC, d.usage_count DESC, d.updated_at DESC
        LIMIT ?`,
    )
    .all(...params, ...terms.map((t) => `%${t}%`), ...k.params, limit) as unknown as HitRow[];
}

function charBigrams(s: string): Set<string> {
  const t = s.replace(/\s+/g, "");
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

/**
 * 字形近似兜底：FTS 与标签都没命中时，用焦点文本和候选条目的字二元组重合度排序。
 * 不做向量、不调模型，纯本地计算；能救「换了个说法但说的是同一件事」的场景。
 */
function fuzzyRows(db: Db, query: CraftQuery, text: string, limit: number): HitRow[] {
  const target = charBigrams(text);
  if (!target.size) return [];
  const k = kindClause(query.kinds);
  const where: string[] = ["d.status = 'active'"];
  const params: (string | number)[] = [];
  if (query.stage && query.stage !== "any" && query.stage !== "") {
    where.push(STAGE_FILTER);
    params.push(query.stage);
  }
  if (query.channel) {
    where.push("(d.channel = ? OR d.channel = '')");
    params.push(query.channel);
  }
  const g = genreWhere(query, true);
  if (g.sql) {
    where.push(g.sql);
    params.push(...g.params);
  }
  const rows = db
    .prepare(
      `SELECT d.* FROM craft_doc d WHERE ${where.join(" AND ")}${k.sql}
        ORDER BY d.importance DESC, d.updated_at DESC LIMIT 300`,
    )
    .all(...params, ...k.params) as unknown as HitRow[];
  const scored = rows
    .map((r) => {
      const doc = charBigrams(`${r.title} ${r.tags_json} ${r.summary}`);
      let hit = 0;
      for (const bg of target) if (doc.has(bg)) hit += 1;
      return { r, overlap: hit / target.size };
    })
    .filter((x) => x.overlap >= 0.2)
    .sort((a, b) => b.overlap - a.overlap);
  return scored.slice(0, limit).map((x) => x.r);
}

export async function selectCraftDocs(db: Db, query: CraftQuery): Promise<CraftHitView[]> {
  const limit = Math.min(12, Math.max(1, query.limit ?? 4));
  const focusText = query.focus?.trim() ?? "";
  const { base, match, terms } = focusText ? expandedMatch(focusText) : { base: "", match: "", terms: [] };
  const seen = new Set<string>();
  const out: CraftHitView[] = [];
  const push = (row: HitRow, score: number) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    out.push({ doc: toDoc(row), score });
  };

  // 字面命中优先：同一批预算里，先给「原话对得上」的条目，再让同义说法补空位
  if (base) {
    const literal = strictRows(db, base, query, limit, { channel: true, genre: true });
    for (const r of literal) push(r, r.score ?? 0);
    if (out.length < limit) {
      const literalAny = strictRows(db, base, query, limit, { channel: true, genre: true, stage: false });
      for (const r of literalAny) {
        if (out.length >= limit) break;
        push(r, (r.score ?? 0) + 0.5);
      }
    }
  }

  if (match && out.length < limit) {
    let rows = strictRows(db, match, query, limit, { channel: true, genre: true });
    if (rows.length < limit) {
      // 当前阶段里命中不够时先放掉阶段（同题材的前后阶段建议同样有用）；
      // 频道与题材始终不放松——女频拿到男频方法论、都市拿到玄幻规则，比少给一条更糟。
      const relaxed = strictRows(db, match, query, limit, { channel: true, genre: true, stage: false });
      for (const r of relaxed) {
        if (!rows.some((x) => x.id === r.id)) rows = [...rows, r];
        if (rows.length >= limit) break;
      }
    }
    for (const r of rows.slice(0, limit)) {
      if (out.length >= limit) break;
      push(r, (r.score ?? 0) + 1);
    }
  }

  // 语义召回：向量相似度补「说法不同但讲同一件事」的空位（需要配 NOVEL_EMBED_MODEL）
  if (out.length < limit && focusText) {
    const semantic = await semanticRows(db, query, limit);
    if (semantic.length) {
      const rows = db
        .prepare(`SELECT d.* FROM craft_doc d WHERE d.id IN (${semantic.map(() => "?").join(",")})`)
        .all(...semantic.map((s) => s.id)) as unknown as HitRow[];
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const s of semantic) {
        if (out.length >= limit) break;
        const row = byId.get(s.id);
        if (row) push(row, 350 - s.score);
      }
    }
  }

  // 同义组标签命中：焦点说的是「打脸」，条目标签写的是「羞辱」
  if (out.length < limit && terms.length) {
    const tagged = tagRows(db, query, terms, limit);
    for (const r of tagged) {
      if (out.length >= limit) break;
      push(r, 200 + r.importance);
    }
  }

  // 字形近似：换了个说法、字面没有一点重合时兜一条
  if (out.length < limit && focusText) {
    const fuzzy = fuzzyRows(db, query, focusText, 2);
    for (const r of fuzzy) {
      if (out.length >= limit) break;
      push(r, 300 + r.importance);
    }
  }

  if (out.length < limit) {
    const pad = fallbackRows(db, query, limit - out.length);
    for (const r of pad) {
      if (out.length >= limit) break;
      push(r, 1000 + r.importance);
    }
  }

  // 无论焦点命中还是兜底，只要整段参考里没有一条具体案例，就用同阶段案例换掉最后一条：
  // 全方法论等于「正确的废话」，写作时需要至少一个能照着拆的样本。
  const kindsAllowCase = !query.kinds || query.kinds.includes("case");
  if (kindsAllowCase && out.length >= 2 && !out.some((h) => h.doc.kind === "case" || h.doc.kind === "asset")) {
    const c = stickyCaseRow(db, query);
    if (c && !seen.has(c.id)) {
      out.pop();
      push(c, 1000 + c.importance);
    }
  }
  // 语义重排：把候选交给模型按焦点排一次；失败就保留上面的顺序
  if (focusText && out.length > 1) {
    const reranked = await rerankCraft(db, query, focusText, out, limit);
    if (reranked?.length) {
      const picked = reranked.slice(0, limit);
      // 重排可能把案例全筛掉；重新保证「至少一条案例」，否则又回到正确的废话
      if (kindsAllowCase && !picked.some((h) => h.doc.kind === "case" || h.doc.kind === "asset")) {
        const c = stickyCaseRow(db, query);
        if (c && !picked.some((h) => h.doc.id === c.id)) {
          const hit = { doc: toDoc(c), score: 1200 };
          if (picked.length >= limit) picked[picked.length - 1] = hit;
          else picked.push(hit);
        }
      }
      // 模型只挑了 1–2 条时，注入太薄；用原顺序的次优条目补到约 520 字，保证参考量不至于太少
      if (picked.length < limit) {
        const used = new Set(picked.map((h) => h.doc.id));
        let approx = picked.reduce((n, h) => n + h.doc.title.length + (h.doc.summary ?? "").length, 0);
        for (const h of out) {
          if (picked.length >= limit || approx >= 520) break;
          if (used.has(h.doc.id)) continue;
          used.add(h.doc.id);
          picked.push(h);
          approx += h.doc.title.length + (h.doc.summary ?? "").length;
        }
      }
      return picked;
    }
  }
  return out;
}

export interface RenderCraftOptions {
  stage: string;
  channel?: string;
  genre?: string;
  focus?: string;
  maxChars?: number;
  limit?: number;
  /** false 时不记录使用次数（预览接口用） */
  touch?: boolean;
}

/** 渲染注入 prompt 的知识参考段；没有内容返回空串 */
export async function renderCraftBlock(db: Db, opts: RenderCraftOptions): Promise<string> {
  const maxChars = Math.max(200, opts.maxChars ?? 900);
  const hits = await selectCraftDocs(db, {
    stage: opts.stage,
    channel: opts.channel,
    genre: opts.genre,
    focus: opts.focus,
    limit: opts.limit ?? 4,
  });
  if (!hits.length) return "";

  const header = "【写作知识库 · 本次参考（方法论/案例，可借鉴结构，不得照抄句子）】";
  const gistBudget = Math.max(60, Math.floor((maxChars - header.length - 40) / hits.length));
  const lines = hits.map(({ doc }) => {
    const label = CRAFT_KIND_LABELS[doc.kind] ?? doc.kind;
    const gist = trimTitlePrefix(craftGist(doc, gistBudget), doc.title);
    return `- [${label}] ${doc.title}${gist ? `：${gist}` : ""}`;
  });
  if (opts.touch !== false) touchCraftUsage(db, hits.map((h) => h.doc.id));
  return [header, ...lines].join("\n");
}

/** 便捷入口：已经有 projectId 的调用方用它，省得自己查频道/题材 */
export async function renderCraftForProject(
  projectId: string,
  stage: string,
  focus: string,
  db: Db = ensureMigrated(),
  maxChars = 900,
): Promise<string> {
  const project = db
    .prepare(`SELECT channel, genre FROM project WHERE id = ?`)
    .get(projectId) as unknown as { channel: string; genre: string } | undefined;
  if (!project) return "";
  return renderCraftBlock(db, {
    stage,
    channel: project.channel,
    genre: project.genre,
    focus,
    maxChars,
  });
}
