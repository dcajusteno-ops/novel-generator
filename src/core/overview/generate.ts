import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { chat, type ChatMessage } from "../llm/client.ts";
import { requireLlm } from "../config/store.ts";
import { parseJsonLoose } from "../llm/jsonRepair.ts";
import { estimateTokens } from "../llm/tokens.ts";
import { ensureBrief, toBriefData, type BriefData } from "../db/repos/brief.ts";
import { getRecipe } from "../recipes/seed.ts";
import type { Recipe } from "../recipes/builtin.ts";
import {
  BATCHES,
  BLOCK_KEYS,
  BLOCK_LABELS,
  validateBlock,
  coerceBlock,
  type BlockKey,
} from "./schemas.ts";
import { buildRepairPrompt, buildSystemPrompt, buildUserPrompt } from "./prompts.ts";
import { renderCraftForProject } from "../craft/retrieval.ts";

export interface BlockState {
  key: BlockKey;
  label: string;
  content: unknown;
  status: string;
  genRevision: number;
  validation: { ok: boolean; error?: string };
  editedBy: string;
}

export interface OverviewState {
  draftId: string | null;
  revision: number;
  status: string;
  blocks: BlockState[];
  confirmed: number;
  total: number;
  readyToCommit: boolean;
}

interface DraftRow {
  id: string;
  project_id: string;
  revision: number;
  status: string;
  brief_revision: number;
}

interface BlockRow {
  block_key: BlockKey;
  content_json: string;
  status: string;
  gen_revision: number;
  edited_by: string;
}

function loadDraft(projectId: string, db: Db, statuses: string[] = ["draft"]): DraftRow | null {
  const marks = statuses.map(() => "?").join(",");
  const row = db
    .prepare(
      `SELECT id, project_id, revision, status, brief_revision FROM overview_draft
        WHERE project_id = ? AND status IN (${marks}) ORDER BY revision DESC, created_at DESC LIMIT 1`,
    )
    .get(projectId, ...statuses) as unknown as DraftRow | undefined;
  return row ?? null;
}

export function createDraft(projectId: string, briefRevision: number, db: Db = ensureMigrated()): DraftRow {
  const existing = loadDraft(projectId, db);
  if (existing) return existing;
  const id = ulid();
  const t = now();
  db.prepare(
    `INSERT INTO overview_draft (id, project_id, revision, status, brief_revision, created_at, updated_at)
     VALUES (?, ?, 1, 'draft', ?, ?, ?)`,
  ).run(id, projectId, briefRevision, t, t);
  return { id, project_id: projectId, revision: 1, status: "draft", brief_revision: briefRevision };
}

export function getOverview(projectId: string, db: Db = ensureMigrated()): OverviewState {
  // 只读视图必须包含已提交的草稿：提交后 status 从 draft 变 committed，
  // 只查 draft 会让总览页误以为"什么都没生成"。
  const draft = loadDraft(projectId, db, ["draft", "committed"]);
  if (!draft) {
    return {
      draftId: null,
      revision: 0,
      status: "empty",
      blocks: BLOCK_KEYS.map((k) => ({
        key: k,
        label: BLOCK_LABELS[k],
        content: null,
        status: "empty",
        genRevision: 0,
        validation: { ok: false, error: "尚未生成" },
        editedBy: "ai",
      })),
      confirmed: 0,
      total: BLOCK_KEYS.length,
      readyToCommit: false,
    };
  }
  const rows = db
    .prepare(`SELECT block_key, content_json, status, gen_revision, edited_by FROM overview_block WHERE draft_id = ?`)
    .all(draft.id) as unknown as BlockRow[];
  const map = new Map(rows.map((r) => [r.block_key, r]));

  const blocks: BlockState[] = BLOCK_KEYS.map((k) => {
    const r = map.get(k);
    if (!r) {
      return {
        key: k,
        label: BLOCK_LABELS[k],
        content: null,
        status: "empty",
        genRevision: 0,
        validation: { ok: false, error: "尚未生成" },
        editedBy: "ai",
      };
    }
    let content: unknown = null;
    try {
      content = JSON.parse(r.content_json);
    } catch {
      content = null;
    }
    const v = validateBlock(k, content);
    return {
      key: k,
      label: BLOCK_LABELS[k],
      content,
      status: r.status,
      genRevision: r.gen_revision,
      validation: v.ok ? { ok: true } : { ok: false, error: v.error },
      editedBy: r.edited_by,
    };
  });

  const confirmed = blocks.filter((b) => b.status === "confirmed").length;
  return {
    draftId: draft.id,
    revision: draft.revision,
    status: draft.status,
    blocks,
    confirmed,
    total: blocks.length,
    readyToCommit: confirmed === blocks.length,
  };
}

function upsertBlock(
  db: Db,
  draftId: string,
  projectId: string,
  key: BlockKey,
  content: unknown,
  status: "draft" | "edited" | "confirmed",
  editedBy: "ai" | "user",
): void {
  const t = now();
  db.prepare(
    `INSERT INTO overview_block
       (id, draft_id, project_id, block_key, ord, content_json, status, gen_revision,
        field_hash_json, edited_by, validation_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)
     ON CONFLICT(draft_id, block_key) DO UPDATE SET
       content_json = excluded.content_json,
       status = excluded.status,
       gen_revision = overview_block.gen_revision + 1,
       edited_by = excluded.edited_by,
       updated_at = excluded.updated_at`,
  ).run(
    ulid(),
    draftId,
    projectId,
    key,
    BLOCK_KEYS.indexOf(key),
    JSON.stringify(content),
    status,
    JSON.stringify({ h: hashOf(content) }),
    editedBy,
    t,
    t,
  );
}

function hashOf(v: unknown): string {
  const s = JSON.stringify(v);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export interface GenerateEvent {
  type: "batch.start" | "batch.done" | "block.done" | "block.fail" | "error";
  batch?: string;
  key?: BlockKey;
  message?: string;
  progress?: { done: number; total: number };
}

export interface GenerateOptions {
  batches?: string[];
  /** 只重生成这几个块（单块重生成用），其余块作为"已定稿"上下文传入 */
  keys?: BlockKey[];
  /** 只生成缺失的块（默认 true） */
  onlyMissing?: boolean;
  onEvent?: (e: GenerateEvent) => void;
}

export async function generateOverview(
  projectId: string,
  opts: GenerateOptions = {},
  db: Db = ensureMigrated(),
): Promise<OverviewState> {
  const cfg = requireLlm(db);

  const briefRow = ensureBrief(projectId, db);
  const brief: BriefData = toBriefData(briefRow);
  const recipeRow =
    brief.genre && brief.subGenre ? getRecipeByGenre(brief.genre, brief.subGenre, db) : null;
  const recipe: Recipe | null = recipeRow
    ? (JSON.parse(recipeRow.payload_json) as Recipe)
    : null;

  const draft = createDraft(projectId, brief.revision, db);
  const state0 = getOverview(projectId, db);
  const existing = new Map(state0.blocks.filter((b) => b.content).map((b) => [b.key, b.content]));

  // 写作知识库：立项阶段只取与本题材/卖点最相关的几条方法论，避免把 55 节技能全塞进来
  const craftFocus = [brief.genre, brief.subGenre, brief.tone, ...brief.mustHave.slice(0, 3), brief.freeText.slice(0, 120)]
    .filter(Boolean)
    .join(" ");
  const craftText = await renderCraftForProject(projectId, "brief", craftFocus, db, 700);

  const targets = opts.keys?.length
    ? [{ id: "single", label: "单块重生成", keys: opts.keys }]
    : (opts.batches?.length
        ? BATCHES.filter((b) => opts.batches!.includes(b.id))
        : BATCHES
      )
        .map((b) => ({
          ...b,
          keys: b.keys.filter((k) => (opts.onlyMissing === false ? true : !existing.has(k))),
        }))
        .filter((b) => b.keys.length > 0);

  if (targets.length === 0) return getOverview(projectId, db);

  // 前一批的产物要作为后一批的约束
  const accepted: Record<string, unknown> = Object.fromEntries(existing);

  for (const batch of targets) {
    opts.onEvent?.({ type: "batch.start", batch: batch.id, message: batch.label });

    // 只重试没过的块：第二次调用不该把已经合格的块再生成一遍（既费 token 又刷日志）
    let pending: BlockKey[] = [...batch.keys];
    let lastRaw = "";
    let lastProblems: string[] = [];

    for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
      const messages: ChatMessage[] = [
        { role: "system", content: buildSystemPrompt(brief, recipe, pending, craftText) },
        { role: "user", content: buildUserPrompt(pending, accepted) },
      ];
      try {
        const res = await chat(cfg, {
          messages,
          json: true,
          maxTokens: 12000,
          timeoutMs: 180_000,
          stage: `overview.${batch.id}`,
          signal: undefined,
          onUsage: (u) => {
            db.prepare(
              `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
               VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
            ).run(ulid(), projectId, `overview.${batch.id}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
          },
        });
        lastRaw = res.text;

        const parsed = parseJsonLoose<Record<string, unknown>>(res.text);
        if (!parsed.ok) throw new Error(`返回不是合法 JSON：${parsed.error}`);

        const problems: string[] = [];
        const failedKeys: BlockKey[] = [];
        const good: [BlockKey, unknown][] = [];
        for (const key of pending) {
          let value = parsed.value[key];
          // 单块重生成时模型常直接返回块内容本身（没有外层 key），这里兼容一下
          if (value === undefined && pending.length === 1) {
            const bare = coerceBlock(key, parsed.value);
            if (validateBlock(key, bare).ok) value = bare;
          }
          if (value === undefined) {
            problems.push(`${key}: 缺少这个键`);
            failedKeys.push(key);
            continue;
          }
          if (key === "title" || key === "blurb") {
            // 多候选项默认选中第一个，避免"确认了但没选"的歧义
            const c = value as { candidates?: unknown[]; chosen?: number };
            if (Array.isArray(c.candidates) && typeof c.chosen !== "number") {
              value = { ...c, chosen: 0 };
            }
          }
          value = coerceBlock(key, value);
          const v = validateBlock(key, value);
          if (v.ok) good.push([key, value]);
          else {
            problems.push(`${key}: ${v.error}`);
            failedKeys.push(key);
          }
        }

        if (good.length > 0) {
          tx(db, () => {
            for (const [key, value] of good) {
              upsertBlock(db, draft.id, projectId, key, value, "draft", "ai");
              accepted[key] = value;
              opts.onEvent?.({ type: "block.done", batch: batch.id, key });
            }
          });
        }

        lastProblems = problems;
        if (problems.length === 0) {
          pending = [];
          opts.onEvent?.({ type: "batch.done", batch: batch.id });
          break;
        }
        if (attempt === 1) {
          opts.onEvent?.({ type: "batch.done", batch: batch.id, message: `部分块未通过：${problems.join("; ").slice(0, 300)}` });
          break;
        }
        pending = failedKeys;
      } catch (err) {
        if (attempt === 1) {
          opts.onEvent?.({ type: "error", batch: batch.id, message: (err as Error).message });
          throw err;
        }
      }
    }

    // 整批都没有一块落库：把 zod 的真实原因抛出去，别再静默留一个空块给用户
    if (pending.length === batch.keys.length) {
      throw new Error(
        `总览生成失败（${batch.label}）：${lastProblems.join("；").slice(0, 400) || "模型没有返回可用内容"}${lastRaw ? `｜原始输出：${lastRaw.slice(0, 200)}` : ""}`,
      );
    }
  }

  const t = now();
  db.prepare(`UPDATE overview_draft SET updated_at = ?, completeness_json = ? WHERE id = ?`).run(
    t,
    JSON.stringify({ estTokens: estimateTokens(JSON.stringify(accepted)) }),
    draft.id,
  );
  return getOverview(projectId, db);
}

function getRecipeByGenre(genre: string, subGenre: string, db: Db) {
  const row = db
    .prepare(`SELECT * FROM genre_recipe WHERE genre = ? AND sub_genre = ? LIMIT 1`)
    .get(genre, subGenre) as unknown as { payload_json: string } | undefined;
  return row ?? null;
}

export function patchBlock(
  projectId: string,
  key: BlockKey,
  content: unknown,
  status: "edited" | "confirmed" | "draft",
  db: Db = ensureMigrated(),
): OverviewState {
  // 允许在没生成过的情况下手工建草稿（导入、测试、纯手填都要走这条路）
  const briefRow = ensureBrief(projectId, db);
  const draft = loadDraft(projectId, db) ?? createDraft(projectId, briefRow.revision, db);
  const v = validateBlock(key, content);
  if (!v.ok && status === "confirmed") throw new Error(`${BLOCK_LABELS[key]} 校验不通过：${v.error}`);
  upsertBlock(db, draft.id, projectId, key, content, status, "user");
  return getOverview(projectId, db);
}
