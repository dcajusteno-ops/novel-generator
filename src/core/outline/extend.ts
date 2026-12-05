import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { getProject } from "../db/repos/project.ts";
import { MAX_CHAPTERS, MAX_PLAN_VOLUMES, MAX_VOLUMES } from "./generate.ts";

const planSchema = z.object({
  volumes: z
    .array(
      z.object({
        title: z.string().min(2).max(30),
        goal: z.string().min(6).max(120),
      }),
    )
    .min(1)
    .max(MAX_VOLUMES),
});

export interface ExtendResult {
  targetChapters: number;
  added: number;
  volumes: { idx: number; title: string; from: number; to: number; goal: string }[];
}

/**
 * 追加章节：把全书目标章数往后延，并为新增区间补上卷骨架。
 * 只新增卷骨架，不删除/重写已有卷；卷纲与章纲由后续写作流程自动补齐。
 */
export async function extendChapters(
  projectId: string,
  addChapters: number,
  db: Db = ensureMigrated(),
  signal?: AbortSignal,
): Promise<ExtendResult> {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");

  // 以前这里静默夹在 120 章：用户要追加 300 章只加 120，还不报错。改成明确拒绝。
  const addRaw = Math.floor(Number(addChapters) || 0);
  if (!Number.isFinite(addRaw) || addRaw < 1) throw new Error("追加章数必须是 ≥1 的整数");
  const add = Math.min(addRaw, MAX_CHAPTERS);
  if (addRaw > add) throw new Error(`一次最多追加 ${add} 章（约 ${MAX_VOLUMES} 卷），请分几次追加`);
  const oldTarget = project.target_chapters;
  const newTarget = oldTarget + add;

  // 已经收官的书不能再往后加中段：大结局章排在目标章数之后，
  // 追加章节会把它们挤到书中间，主线就乱了。
  const finaleRows = db
    .prepare(
      `SELECT chapter_idx AS idx FROM outline_chapter
        WHERE project_id = ? AND is_finale = 1 ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as { idx: number }[];
  if (finaleRows.length > 0) {
    const from = finaleRows[0].idx;
    const to = finaleRows[finaleRows.length - 1].idx;
    throw new Error(
      `本书已经有大结局章（第 ${from}${to > from ? `–${to}` : ""} 章），不能再追加中段章节；` +
        "确实要续写，先在章纲页删掉大结局章纲与对应正文。",
    );
  }

  const vols = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter, goal FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as unknown as {
    idx: number;
    title: string;
    from_chapter: number;
    to_chapter: number;
    goal: string;
  }[];
  if (vols.length === 0) throw new Error("还没有卷骨架，先生成全书大纲再追加");
  const last = vols[vols.length - 1];
  const nextIdx = last.idx + 1;

  const book = db
    .prepare(`SELECT logline, theme, ending FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as { logline: string; theme: string; ending: string } | undefined;
  const detailRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as unknown as { detail_json: string } | undefined;
  let coreConflict = "";
  let protagonistArc = "";
  try {
    const d = detailRow ? (JSON.parse(detailRow.detail_json) as { coreConflict?: string; protagonistArc?: string }) : null;
    coreConflict = d?.coreConflict ?? "";
    protagonistArc = d?.protagonistArc ?? "";
  } catch {
    /* 旧版大纲没有 detail，不影响追加 */
  }

  // 按这本书已有的卷密度折算（500 章 33 卷 ≈ 15 章/卷；1800 章 60 卷 ≈ 30 章/卷），
  // 别用固定 15 章/卷，否则长篇追加出来的卷会比原书薄一半。
  const density = Math.max(8, oldTarget / Math.max(1, vols.length));
  const count = Math.max(1, Math.min(MAX_PLAN_VOLUMES, Math.ceil(add / density)));
  if (nextIdx + count - 1 > MAX_VOLUMES) {
    throw new Error(
      `这本书已经有 ${vols.length} 卷，再追加 ${count} 卷会超过单本 ${MAX_VOLUMES} 卷上限；请减少追加章数或另开一本`,
    );
  }
  const chunk = Math.ceil(add / count);
  const ranges = Array.from({ length: count }, (_, i) => ({
    from: oldTarget + i * chunk + 1,
    to: Math.min(newTarget, oldTarget + (i + 1) * chunk),
  })).filter((r) => r.from <= r.to);

  const cfg = requireLlm(db);
  const { value } = await callJson({
    cfg,
    schema: planSchema,
    stage: `outline.extend.${oldTarget + 1}-${newTarget}`,
    maxTokens: 2000,
    temperature: 0.7,
    repairs: 2,
    signal,
    system: [
      "你是这本书的续卷策划。主线已经规划到第 " + oldTarget + " 章，现在要在不推翻既有主线、不改变既有结局方向的前提下，向后追加新章。",
      "只输出 JSON，不要解释。",
      "",
      "【硬规则】",
      `1. 必须给出 ${ranges.length} 个新卷，按顺序覆盖第 ${oldTarget + 1}–${newTarget} 章。`,
      "2. 每卷的 goal 必须写清「谁要什么、被什么挡住、失败会怎样」，不能只写「成长」「逆袭」。",
      "3. 新卷要延续既有压力曲线，给主线增加新的冲突层次，不能重写已规划章节，也不能提前揭穿既有结局。",
      "4. title 控制在 20 字内，不要带卷号。",
      "",
      '【输出格式】{"volumes":[{"title":"卷名","goal":"一句话目标"}]}',
    ].join("\n"),
    user: [
      `书名：${project.title}`,
      book ? `一句话故事：${book.logline}` : "",
      book ? `主题：${book.theme}` : "",
      book ? `结局方向：${book.ending}` : "",
      coreConflict ? `核心冲突：${coreConflict}` : "",
      protagonistArc ? `主角弧：${protagonistArc}` : "",
      "",
      "【已有结尾卷】",
      vols
        .slice(-2)
        .map((v) => `第${v.idx}卷《${v.title}》（第 ${v.from_chapter}–${v.to_chapter} 章）：${v.goal}`)
        .join("\n"),
      "",
      `请为第 ${oldTarget + 1}–${newTarget} 章设计 ${ranges.length} 个新卷的卷名与目标。`,
    ]
      .filter(Boolean)
      .join("\n"),
    onUsage: (u) => {
      db.prepare(
        `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
         VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
      ).run(
        ulid(),
        projectId,
        `outline.extend.${oldTarget + 1}-${newTarget}`,
        u.model,
        u.promptTokens,
        u.completionTokens,
        u.latencyMs,
        now(),
      );
    },
  });

  const volumes = ranges.map((r, i) => {
    const planned = value.volumes[i];
    return {
      idx: nextIdx + i,
      title: planned?.title ?? `新章卷 · ${r.from}–${r.to}`,
      from: r.from,
      to: r.to,
      goal: planned?.goal ?? "承接前卷压力，把主线推进到新的阶段。",
    };
  });

  const t = now();
  tx(db, () => {
    const insV = db.prepare(
      `INSERT INTO outline_volume (id, project_id, idx, title, from_chapter, to_chapter, goal, conflict_escalation,
        climax_json, arc_json, beats_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '{}', '{}', '[]', 'draft', ?, ?)`,
    );
    for (const v of volumes) insV.run(ulid(), projectId, v.idx, v.title, v.from, v.to, v.goal, t, t);
    db.prepare(`UPDATE project SET target_chapters = ?, updated_at = ? WHERE id = ?`).run(newTarget, t, projectId);
  });

  return { targetChapters: newTarget, added: add, volumes };
}
