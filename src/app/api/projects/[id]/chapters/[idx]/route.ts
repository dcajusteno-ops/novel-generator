import { ensureMigrated } from "@/core/db/migrate";
import { now, ulid } from "@/core/util/id";
import { countCjk } from "@/core/quality/metrics";
import { verifyContinuity } from "@/core/continuity/verify.ts";
import { refreshChapterDerived } from "@/core/chapters/derive";
import { scrubBrokenChars } from "@/core/chapters/sanitize";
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
        `SELECT goal, cast_json, hook_type, hook_text, must_hit_json, word_budget, status AS outline_status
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
    let ch = db
      .prepare(`SELECT id, current_version FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(id, chapterIdx) as unknown as { id: string; current_version: number } | undefined;
    let created = false;

    // 允许在没生成过的情况下直接手写：章纲已有占位行，正文行按需创建
    if (!ch) {
      const oc = db
        .prepare(`SELECT goal FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
        .get(id, chapterIdx) as unknown as { goal: string } | undefined;
      const newId = ulid();
      const t0 = now();
      db.prepare(
        `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', 0, 'draft', 'manual', 1, ?, ?)`,
      ).run(newId, id, chapterIdx, oc?.goal?.slice(0, 20) ?? "", t0, t0);
      ch = { id: newId, current_version: 1 };
      created = true;
    }

    // 人改的正文不重排、不去重，只把 U+FFFD 这类不可读字符清掉（前端会显示成 ◆ 或 �）
    const text = scrubBrokenChars(body.content).trim();
    const cjk = countCjk(text);
    if (cjk < 200) {
      return fail("INVALID", "正文太短（不足 200 字），请确认内容后再保存", 422);
    }
    const beforeCjk = Number(
      (db.prepare(`SELECT word_count FROM chapter WHERE id = ?`).get(ch.id) as { word_count?: number } | undefined)
        ?.word_count ?? 0,
    );
    if (beforeCjk > 400 && cjk < beforeCjk * 0.4) {
      return fail(
        "INVALID",
        `正文从 ${beforeCjk} 字删到 ${cjk} 字，幅度过大。如确实要大幅删改，请直接在这一章里删减并保留完整段落，或使用重新生成。`,
        422,
      );
    }
    const version = created ? 1 : ch.current_version + 1;
    const t = now();

    db.prepare(
      `UPDATE chapter SET content = ?, word_count = ?, current_version = ?, status = 'needs_review', updated_at = ? WHERE id = ?`,
    ).run(text, cjk, version, t, ch.id);
    db.prepare(
      `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`,
    ).run(ulid(), ch.id, version, text, cjk, "人工修改", t);
    // 正文变了，反推出的章纲就过期了
    db.prepare(
      `UPDATE outline_chapter SET status = 'needs_resync', updated_at = ? WHERE project_id = ? AND chapter_idx = ?`,
    ).run(t, id, chapterIdx);

    // 手改后必须重算派生数据：旧摘要/状态卡/台账缓存/FTS 都会继续误导下一章
    await refreshChapterDerived(id, chapterIdx, db, { summary: cjk > 200, state: cjk > 200 });

    // 保存后立刻跑确定性规则自检：只报告，不撤销保存；有硬冲突时保持 needs_review
    let ruleIssues: { type: string; description: string }[] = [];
    try {
      ruleIssues = verifyContinuity(id, db, { from: chapterIdx, to: chapterIdx })
        .filter((i) => i.severity === "error")
        .map((i) => ({ type: i.type, description: i.description }));
    } catch {
      ruleIssues = [];
    }

    return ok({ version, wordCount: cjk, ruleIssues });
  } catch (e) {
    return handleError(e);
  }
}
