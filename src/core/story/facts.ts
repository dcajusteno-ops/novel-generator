import type { Db } from "../db/driver.ts";
import { now, ulid } from "../util/id.ts";
import { getContract, type BookContract, type ChapterContract } from "../outline/contract.ts";

/**
 * 全书事实登记表：人物、物品、任务。
 *
 * 大纲期从契约同步进来，正文期作为「这个名字/这件东西/这个任务只有这样写」
 * 的权威清单注入上下文；结算/检测按它核对，避免名字、归属、任务状态各写各的。
 */
export type StoryFactKind = "person" | "item" | "task";

export interface StoryFact {
  id: string;
  kind: StoryFactKind;
  key: string;
  value: Record<string, unknown>;
  chapterIdx: number;
  locked: boolean;
  source: string;
  updatedAt: number;
}

function tableReady(db: Db): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='story_fact'`).get());
}

export function upsertStoryFact(
  projectId: string,
  input: { kind: StoryFactKind; key: string; value?: Record<string, unknown>; chapterIdx?: number; source?: string; locked?: boolean },
  db: Db,
): void {
  if (!tableReady(db)) return;
  const key = input.key.trim();
  if (!key) return;
  const t = now();
  const value = JSON.stringify(input.value ?? {});
  db.prepare(
    `INSERT INTO story_fact (id, project_id, kind, key, value_json, chapter_idx, locked, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, kind, key) DO UPDATE SET
       value_json = excluded.value_json,
       chapter_idx = max(story_fact.chapter_idx, excluded.chapter_idx),
       locked = excluded.locked,
       source = excluded.source,
       updated_at = excluded.updated_at`,
  ).run(
    ulid(),
    projectId,
    input.kind,
    key,
    value,
    input.chapterIdx ?? 0,
    input.locked === false ? 0 : 1,
    input.source ?? "outline",
    t,
    t,
  );
}

export function listStoryFacts(projectId: string, db: Db, kind?: StoryFactKind): StoryFact[] {
  if (!tableReady(db)) return [];
  const rows = (kind
    ? db.prepare(`SELECT * FROM story_fact WHERE project_id = ? AND kind = ? ORDER BY kind, chapter_idx, key`).all(projectId, kind)
    : db.prepare(`SELECT * FROM story_fact WHERE project_id = ? ORDER BY kind, chapter_idx, key`).all(projectId)) as unknown as {
    id: string;
    kind: StoryFactKind;
    key: string;
    value_json: string;
    chapter_idx: number;
    locked: number;
    source: string;
    updated_at: number;
  }[];
  return rows.map((r) => {
    let value: Record<string, unknown> = {};
    try {
      value = JSON.parse(r.value_json) as Record<string, unknown>;
    } catch {
      value = {};
    }
    return { id: r.id, kind: r.kind, key: r.key, value, chapterIdx: r.chapter_idx, locked: Boolean(r.locked), source: r.source, updatedAt: r.updated_at };
  });
}

/**
 * 从大纲契约同步事实：
 *  - 人物：姓名 + 角色/别名（全书唯一，正文只能用登记名或别名）
 *  - 物品：初始状态与归属
 *  - 任务：目标与完成条件；章纲 taskProgress 推进状态
 */
export function syncStoryFacts(projectId: string, db: Db): { people: number; items: number; tasks: number } {
  if (!tableReady(db)) return { people: 0, items: 0, tasks: 0 };
  const book = getContract<BookContract>(projectId, "book", 0, db)?.value;
  let people = 0;
  let items = 0;
  let tasks = 0;
  if (book) {
    for (const p of book.people ?? []) {
      upsertStoryFact(projectId, { kind: "person", key: p.name, value: { role: p.role ?? null, aliases: p.aliases ?? [] }, source: "book-contract" }, db);
      people += 1;
    }
    for (const it of book.keyItems) {
      upsertStoryFact(projectId, { kind: "item", key: it.name, value: { initial: it.initial ?? null }, source: "book-contract" }, db);
      items += 1;
    }
    for (const t of book.tasks ?? []) {
      upsertStoryFact(projectId, { kind: "task", key: t.key, value: { goal: t.goal, steps: t.steps ?? null, doneWhen: t.doneWhen ?? null, status: "open" }, source: "book-contract" }, db);
      tasks += 1;
    }
  }
  // 章纲推进任务状态（按章序回放，后写覆盖先写）
  const chapters = db
    .prepare(`SELECT ref_idx, contract_json FROM outline_contract WHERE project_id = ? AND scope = 'chapter' ORDER BY ref_idx`)
    .all(projectId) as unknown as { ref_idx: number; contract_json: string }[];
  for (const row of chapters) {
    let cc: ChapterContract | null = null;
    try {
      cc = JSON.parse(row.contract_json) as ChapterContract;
    } catch {
      continue;
    }
    for (const t of cc.taskProgress ?? []) {
      const cur = listStoryFacts(projectId, db, "task").find((f) => f.key === t.key);
      const goal = (cur?.value.goal as string | undefined) ?? t.note ?? t.key;
      upsertStoryFact(
        projectId,
        {
          kind: "task",
          key: t.key,
          value: { ...(cur?.value ?? {}), goal, status: t.status, statusChapter: row.ref_idx },
          chapterIdx: row.ref_idx,
          source: "chapter-contract",
        },
        db,
      );
      if (t.status === "done") tasks += 1;
    }
  }
  return { people, items, tasks };
}

/** 注入提示词：≤900 字，只写对写作有约束力的信息 */
export function renderStoryFacts(projectId: string, db: Db, maxChars = 900): string {
  const all = listStoryFacts(projectId, db);
  if (!all.length) return "";
  const people = all.filter((f) => f.kind === "person").slice(0, 12);
  const items = all.filter((f) => f.kind === "item").slice(0, 10);
  const tasks = all.filter((f) => f.kind === "task").slice(0, 8);
  const lines: string[] = ["【全书事实 · 名字/物品/任务只能按这里写】"];
  if (people.length) {
    lines.push(
      `人物：${people
        .map((p) => {
          const role = typeof p.value.role === "string" ? p.value.role : "";
          const aliases = Array.isArray(p.value.aliases) ? (p.value.aliases as string[]).slice(0, 2) : [];
          return `${p.key}${role ? `（${role}）` : ""}${aliases.length ? `，别名 ${aliases.join("/")}` : ""}`;
        })
        .join("；")}`,
    );
  }
  if (items.length) {
    lines.push(
      `物品：${items
        .map((it) => `${it.key}${typeof it.value.initial === "string" && it.value.initial ? `（初始：${it.value.initial}）` : ""}`)
        .join("；")}`,
    );
  }
  if (tasks.length) {
    lines.push(
      `任务：${tasks
        .map((t) => {
          const st = t.value.status === "done" ? "已完成" : t.value.status === "failed" ? "失败" : "进行中";
          return `${t.key}（${st}${t.chapterIdx ? `，第 ${t.chapterIdx} 章` : ""}）`;
        })
        .join("；")}`,
    );
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
