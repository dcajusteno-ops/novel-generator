import { ensureMigrated } from "@/core/db/migrate";
import { verifyContinuity } from "@/core/continuity/verify.ts";
import { applyManualContent, ManualSaveError } from "@/core/chapters/manual-save";
import { getSettleResult } from "@/core/chapters/settle";
import { resolveChapterBudget } from "@/core/chapters/budget";
import { handleError, fail, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; idx: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const db = ensureMigrated();
    const ch = db
      .prepare(
        `SELECT id, chapter_idx, title, content, word_count, status, current_version, quality_json, updated_at
           FROM chapter WHERE project_id = ? AND chapter_idx = ?`,
      )
      .get(id, chapterIdx) as unknown as
      | {
          id: string;
          chapter_idx: number;
          title: string;
          content: string;
          word_count: number;
          status: string;
          current_version: number;
          quality_json: string | null;
          updated_at: number;
        }
      | undefined;

    const oc = db
      .prepare(
        `SELECT goal, cast_json, hook_type, hook_text, must_hit_json, word_budget, is_finale, status AS outline_status
           FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`,
      )
      .get(id, chapterIdx) as unknown as
      | {
          goal: string;
          cast_json: string | null;
          hook_type: string | null;
          hook_text: string | null;
          must_hit_json: string;
          word_budget: number;
          is_finale: number;
          outline_status: string;
        }
      | undefined;

    const summary = ch
      ? (db.prepare(`SELECT l1, l2, mood FROM chapter_summary WHERE chapter_id = ?`).get(ch.id) as unknown as
          | { l1: string; l2: string; mood: string }
          | undefined)
      : undefined;

    // 最近一次「模型生成」的时间：deslop/手改会新增版本，但不能覆盖真正的生成时间
    const genVersion = ch
      ? (db
          .prepare(`SELECT created_at FROM chapter_version WHERE chapter_id = ? AND source = 'gen' ORDER BY version DESC LIMIT 1`)
          .get(ch.id) as unknown as { created_at: number } | undefined)
      : undefined;

    const quality = ch
      ? (db
          .prepare(
            `SELECT metrics_json, gate_json, verdict, stage, created_at FROM chapter_quality
              WHERE chapter_id = ? ORDER BY created_at DESC LIMIT 1`,
          )
          .get(ch.id) as unknown as
          | { metrics_json: string; gate_json: string; verdict: string; stage: string; created_at: number }
          | undefined)
      : undefined;

    let ruleIssues: { type: string; description: string }[] = [];
    if (ch) {
      try {
        ruleIssues = verifyContinuity(id, db, { from: chapterIdx, to: chapterIdx })
          .filter((i) => i.severity === "error")
          .map((i) => ({ type: i.type, description: i.description }));
      } catch {
        ruleIssues = [];
      }
    }

    return ok({
      ruleIssues,
      chapter: ch
        ? {
            id: ch.id,
            chapterIdx: ch.chapter_idx,
            title: ch.title,
            content: ch.content,
            wordCount: ch.word_count,
            status: ch.status,
            version: ch.current_version,
            generatedAt: genVersion?.created_at ?? ch.updated_at,
            updatedAt: ch.updated_at,
            quality: ch.quality_json ? JSON.parse(ch.quality_json) : null,
          }
        : null,
      outline: oc
        ? {
            goal: oc.goal,
            cast: safeArr(oc.cast_json),
            hookType: oc.hook_type,
            hookText: oc.hook_text,
            mustHit: safeArr(oc.must_hit_json),
            wordBudget: oc.word_budget,
            isFinale: oc.is_finale === 1,
            status: oc.outline_status,
          }
        : null,
      summary: summary ?? null,
      settle: getSettleResult(id, chapterIdx, db),
      budget: (() => {
        const b = resolveChapterBudget(id, chapterIdx, db);
        return { ...b, over: (ch?.word_count ?? 0) > b.softMax };
      })(),
      quality: quality
        ? {
            metrics: JSON.parse(quality.metrics_json),
            gates: JSON.parse(quality.gate_json),
            verdict: quality.verdict,
            stage: quality.stage,
          }
        : null,
    });
  } catch (e) {
    return handleError(e);
  }
}

function safeArr(s: string | null): unknown[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** 手动保存：永远新增版本，不覆盖历史 */
export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("INVALID", "章节号不合法", 422);

    const body = (await req.json().catch(() => ({}))) as { content?: string };
    if (typeof body.content !== "string") return fail("INVALID", "缺少 content", 422);

    const db = ensureMigrated();
    try {
      const result = await applyManualContent({
        projectId: id,
        chapterIdx,
        content: body.content,
        db,
        checkContinuity: true,
      });
      return ok({ version: result.version, wordCount: result.wordCount, ruleIssues: result.ruleIssues });
    } catch (e) {
      // 校验失败按原样返回 422（不能让 handleError 统一翻成 INTERNAL 500）
      if (e instanceof ManualSaveError) return fail(e.code, e.message, e.status);
      throw e;
    }
  } catch (e) {
    return handleError(e);
  }
}
