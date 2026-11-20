import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { ulid } from "@/core/util/id";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const ALLOWED = new Set(["planned", "paid_off", "abandoned"]);

/** 列出本书登记的伏笔及其回收状态，供大纲页人工核对 */
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const db = ensureMigrated();
    const rows = db
      .prepare(
        `SELECT key, title, status, plant_chapter, due_chapter, payoff_chapter, note
           FROM foreshadow WHERE project_id = ?
          ORDER BY COALESCE(payoff_chapter, due_chapter, 99999), key`,
      )
      .all(id);
    return ok({ foreshadows: rows });
  } catch (e) {
    return handleError(e);
  }
}

/**
 * 人工标记伏笔状态。
 * 全书检测的「到期未回收」就看这个状态；没有入口时用户只能看着 5 条 warn 干瞪眼。
 */
export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson<{ key?: string; status?: string; payoffChapter?: number }>(req);
    const key = typeof body.key === "string" ? body.key.trim() : "";
    const status = typeof body.status === "string" ? body.status : "";
    if (!key) return fail("BAD_REQUEST", "缺少伏笔 key");
    if (!ALLOWED.has(status)) return fail("BAD_REQUEST", "status 只能是 planned / paid_off / abandoned");

    const db = ensureMigrated();
    const row = db
      .prepare(`SELECT id, key, due_chapter, payoff_chapter FROM foreshadow WHERE project_id = ? AND key = ?`)
      .get(id, key) as unknown as
      | { id: string; key: string; due_chapter: number | null; payoff_chapter: number | null }
      | undefined;
    if (!row) return fail("NOT_FOUND", `没有登记名为「${key}」的伏笔`, 404);

    const t = Date.now();
    let payoff: number | null = null;
    if (status !== "planned") {
      const p = Number(body.payoffChapter);
      payoff = Number.isFinite(p) && p > 0 ? Math.floor(p) : (row.payoff_chapter ?? row.due_chapter ?? null);
    }

    db.prepare(`UPDATE foreshadow SET status = ?, payoff_chapter = ?, updated_at = ? WHERE id = ?`).run(
      status,
      payoff,
      t,
      row.id,
    );

    // 留一条事件，方便之后回看是谁在什么时候改的
    if (status !== "planned" && payoff != null) {
      const action = status === "abandoned" ? "abandon" : "payoff";
      const hit = db
        .prepare(`SELECT 1 AS x FROM foreshadow_event WHERE foreshadow_id = ? AND chapter_idx = ? AND action = ?`)
        .get(row.id, payoff, action);
      if (!hit) {
        db.prepare(
          `INSERT INTO foreshadow_event (id, foreshadow_id, chapter_idx, action, quote, created_at)
           VALUES (?, ?, ?, ?, NULL, ?)`,
        ).run(ulid(), row.id, payoff, action, t);
      }
    }

    const updated = db
      .prepare(`SELECT key, title, status, due_chapter, payoff_chapter FROM foreshadow WHERE id = ?`)
      .get(row.id);
    return ok({ foreshadow: updated });
  } catch (e) {
    return handleError(e);
  }
}
