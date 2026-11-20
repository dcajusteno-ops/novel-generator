import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";

/** 只校验根是对象；各字段的形状由 normalizeCanon 容错处理（小模型经常把数组写成对象） */
const canonSchema = z.object({
  names: z.unknown().optional(),
  goldenFinger: z.unknown().optional(),
  plantedForeshadow: z.unknown().optional(),
  voice: z.unknown().optional(),
  worldFacts: z.unknown().optional(),
});

export interface CanonPayload {
  names: { name: string; kind: "person" | "place" | "item" | "org"; firstChapter: number; quote: string; role?: string }[];
  goldenFinger: {
    name: string;
    firstRevealChapter: number;
    revealMode: string;
    firstUseEffect: string;
    costShown: string;
    limitsShown: string[];
    quote: string;
  } | null;
  plantedForeshadow: { key: string; dueHint?: string; quote: string }[];
  voice: { pov: string; speechHabit: string[]; sampleQuote: string } | null;
  worldFacts: { key: string; value: string; quote: string }[];
}

function asArray(v: unknown): Record<string, unknown>[] {
  if (Array.isArray(v)) {
    return v.map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : { value: x }));
  }
  if (v && typeof v === "object") {
    return Object.entries(v as Record<string, unknown>).map(([k, val]) =>
      val && typeof val === "object"
        ? { key: k, name: k, ...(val as Record<string, unknown>) }
        : { key: k, name: k, value: val },
    );
  }
  return [];
}

function strOf(v: unknown, max = 80): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function numOf(v: unknown, def = 1): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.round(n)) : def;
}

/**
 * 把小模型的自由输出归一成固定结构。
 * 原则：形状可以歪，但每条约束仍然要过 quote 回查——不因为字段缺失就整批失败。
 */
function normalizeCanon(raw: unknown): CanonPayload {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  const names = asArray(r.names).flatMap((n) => {
    const name = strOf(n.name ?? n.key ?? n.value, 16);
    const quote = strOf(n.quote ?? n.evidence ?? n.value ?? n.name, 80);
    const kindRaw = String(n.kind ?? "person");
    const kind = (["person", "place", "item", "org"].includes(kindRaw) ? kindRaw : "person") as
      | "person"
      | "place"
      | "item"
      | "org";
    return name && quote ? [{ name, kind, firstChapter: numOf(n.firstChapter), quote, role: strOf(n.role, 20) || undefined }] : [];
  });

  const gfRaw = (r.goldenFinger && typeof r.goldenFinger === "object" ? r.goldenFinger : null) as Record<
    string,
    unknown
  > | null;
  const gfName = strOf(gfRaw?.name ?? gfRaw?.key, 20);
  const gfQuote = strOf(gfRaw?.quote ?? gfRaw?.evidence ?? gfRaw?.name, 80);
  const goldenFinger =
    gfRaw && gfName && gfQuote
      ? {
          name: gfName,
          firstRevealChapter: numOf(gfRaw.firstRevealChapter),
          revealMode: strOf(gfRaw.revealMode ?? gfRaw.reveal ?? gfRaw.mode, 80) || "正文中首次显现",
          firstUseEffect: strOf(gfRaw.firstUseEffect ?? gfRaw.effect, 100) || "首次使用产生效果",
          costShown: strOf(gfRaw.costShown ?? gfRaw.cost, 80) || "有代价",
          limitsShown: asArray(gfRaw.limitsShown ?? gfRaw.limits)
            .map((x) => strOf(x.value ?? x.text, 50))
            .filter(Boolean)
            .slice(0, 6),
          quote: gfQuote,
        }
      : null;

  const plantedForeshadow = asArray(r.plantedForeshadow).flatMap((f) => {
    const key = strOf(f.key ?? f.name, 20);
    const quote = strOf(f.quote ?? f.evidence ?? f.key ?? f.name, 80);
    return key && quote ? [{ key, dueHint: strOf(f.dueHint ?? f.due, 30) || undefined, quote }] : [];
  });

  const voiceRaw = (r.voice && typeof r.voice === "object" ? r.voice : null) as Record<string, unknown> | null;
  const sampleQuote = strOf(voiceRaw?.sampleQuote ?? voiceRaw?.quote, 80);
  const voice = sampleQuote
    ? {
        pov: strOf(voiceRaw?.pov, 20) || "第三人称限知",
        speechHabit: asArray(voiceRaw?.speechHabit ?? voiceRaw?.habits)
          .map((x) => strOf(x.value ?? x.text, 30))
          .filter(Boolean)
          .slice(0, 5),
        sampleQuote,
      }
    : null;

  const worldFacts = asArray(r.worldFacts).flatMap((w) => {
    const key = strOf(w.key ?? w.name, 20);
    const value = strOf(w.value ?? w.content ?? w.description, 60);
    const quote = strOf(w.quote ?? w.evidence ?? w.value ?? w.content, 80);
    return key && value && quote ? [{ key, value, quote }] : [];
  });

  return { names, goldenFinger, plantedForeshadow, voice, worldFacts };
}

export interface ExtractResult {
  constraints: number;
  droppedQuotes: number;
  payload: CanonPayload | null;
  revision: number;
}

/**
 * 从已写正文里抽取「不可违背的契约」。
 *
 * 防编造铁律：每条必须带 quote，且 quote 必须能在对应章节正文里逐字找到，
 * 找不到整条丢弃。首现章号也不信模型自述，用搜索反查。
 */
export async function extractCanon(
  projectId: string,
  chapters: number[],
  db: Db = ensureMigrated(),
): Promise<ExtractResult> {
  const cfg = requireLlm(db);

  const rows = db
    .prepare(`SELECT chapter_idx, content FROM chapter WHERE project_id = ? ORDER BY chapter_idx`)
    .all(projectId) as unknown as { chapter_idx: number; content: string }[];
  const wanted = rows.filter((r) => chapters.includes(r.chapter_idx) && r.content.length > 200);
  if (wanted.length === 0) throw new Error("没有可抽取的正文");

  const text = wanted.map((r) => `【第${r.chapter_idx}章】\n${r.content}`).join("\n\n");

  const { value: raw } = await callJson({
    cfg,
    schema: canonSchema,
    stage: "opening.canon",
    maxTokens: 3500,
    temperature: 0.1,
    system: [
      "你是这本书的校勘。从已写正文里抽取「后面不能再违背」的事实。",
      "只输出 JSON。**每一条都必须附 quote，且 quote 必须是正文里逐字存在的原文片段**（10–40 字）。",
      "找不到原文依据的，不要写。宁可漏，不要编。",
      "必须使用以下英文字段名，不要改成中文键名。结构示例：",
      '{"names":[{"name":"人名","kind":"person","firstChapter":1,"quote":"正文原句","role":"主角"}],"goldenFinger":{"name":"金手指名","firstRevealChapter":1,"revealMode":"怎么显现","firstUseEffect":"用了之后什么效果","costShown":"什么代价","limitsShown":["限制"],"quote":"正文原句"},"plantedForeshadow":[{"key":"线索名","dueHint":"何时回收","quote":"正文原句"}],"voice":{"pov":"第三人称限知","speechHabit":["说话习惯"],"sampleQuote":"正文原句"},"worldFacts":[{"key":"事实名","value":"事实内容","quote":"正文原句"}]}',
      "names：出现过的人名/地名/物品/组织，附首现章号。",
      "goldenFinger：金手指第一次怎么显现的、用了之后什么效果、付出了什么代价、被提到了哪些限制。没写到就给 null。",
      "plantedForeshadow：埋下但没解释的线索，key 用不超过 20 字的短语。",
      "voice：叙述视角、主角说话习惯、一句能代表他语气的原文。",
      "worldFacts：正文里已经确立的硬事实（宗门名、单位、境界称谓等）。",
    ].join("\n"),
    user: text.slice(0, 20000),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, 'opening.canon', ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(ulid(), projectId, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
    },
  });

  const value = normalizeCanon(raw);

  // 逐条回查
  const chapterText = new Map(wanted.map((r) => [r.chapter_idx, r.content]));
  const allText = wanted.map((r) => r.content).join("\n");
  let dropped = 0;

  const findChapterOf = (quote: string): number | null => {
    for (const [idx, content] of chapterText) if (content.includes(quote)) return idx;
    return null;
  };

  const constraints: { kind: string; key: string; value: unknown; fromChapter: number | null; quote: string }[] = [];

  for (const n of value.names) {
    if (!allText.includes(n.quote)) {
      dropped++;
      continue;
    }
    const real = findChapterOf(n.quote) ?? n.firstChapter;
    constraints.push({ kind: n.kind === "person" ? "name" : n.kind, key: n.name, value: { kind: n.kind, role: n.role, firstChapter: real }, fromChapter: real, quote: n.quote });
  }

  if (value.goldenFinger && allText.includes(value.goldenFinger.quote)) {
    const gf = value.goldenFinger;
    const real = findChapterOf(gf.quote) ?? gf.firstRevealChapter;
    constraints.push({
      kind: "gf_reveal",
      key: gf.name,
      value: {
        name: gf.name,
        firstRevealChapter: real,
        revealMode: gf.revealMode,
        firstUseEffect: gf.firstUseEffect,
        costShown: gf.costShown,
        limitsShown: gf.limitsShown,
      },
      fromChapter: real,
      quote: gf.quote,
    });
  } else if (value.goldenFinger) {
    dropped++;
  }

  for (const f of value.plantedForeshadow) {
    if (!allText.includes(f.quote)) {
      dropped++;
      continue;
    }
    constraints.push({ kind: "foreshadow", key: f.key, value: { key: f.key, dueHint: f.dueHint }, fromChapter: findChapterOf(f.quote), quote: f.quote });
  }

  if (value.voice && allText.includes(value.voice.sampleQuote)) {
    constraints.push({
      kind: "voice",
      key: "protagonist_voice",
      value: { pov: value.voice.pov, speechHabit: value.voice.speechHabit, sampleQuote: value.voice.sampleQuote },
      fromChapter: findChapterOf(value.voice.sampleQuote),
      quote: value.voice.sampleQuote,
    });
  } else if (value.voice) dropped++;

  for (const w of value.worldFacts) {
    if (!allText.includes(w.quote)) {
      dropped++;
      continue;
    }
    constraints.push({ kind: "world_fact", key: w.key, value: { key: w.key, value: w.value }, fromChapter: findChapterOf(w.quote), quote: w.quote });
  }

  const t = now();
  const revision =
    ((db.prepare(`SELECT max(revision) AS r FROM opening_canon WHERE project_id = ?`).get(projectId) as unknown as {
      r: number | null;
    })?.r ?? 0) + 1;

  tx(db, () => {
    const ins = db.prepare(
      `INSERT INTO canon_constraint (id, project_id, kind, key, value_json, source, locked, from_chapter, evidence_quote, created_at)
       VALUES (?, ?, ?, ?, ?, 'opening_text', 1, ?, ?, ?)
       ON CONFLICT(project_id, kind, key) DO UPDATE SET
         value_json = excluded.value_json,
         from_chapter = excluded.from_chapter,
         evidence_quote = excluded.evidence_quote`,
    );
    for (const c of constraints) {
      ins.run(ulid(), projectId, c.kind, c.key, JSON.stringify(c.value), c.fromChapter, c.quote, t);
    }

    db.prepare(
      `INSERT INTO opening_canon (id, project_id, revision, payload_json, chapter_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(ulid(), projectId, revision, JSON.stringify(value), wanted.length, t);

    // 伏笔台账：抽到就登记，已存在的只更新
    const insF = db.prepare(
      `INSERT INTO foreshadow (id, project_id, key, title, plant_chapter, due_chapter, open_priority, status, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 'small', 'planted', ?, ?, ?)
       ON CONFLICT(project_id, key) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
    );
    for (const f of value.plantedForeshadow) {
      if (!allText.includes(f.quote)) continue;
      const plant = findChapterOf(f.quote) ?? 1;
      insF.run(ulid(), projectId, f.key, f.key, plant, f.dueHint ?? null, t, t);
    }
  });

  return { constraints: constraints.length, droppedQuotes: dropped, payload: value, revision };
}
