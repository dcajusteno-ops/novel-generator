import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { getProtagonistName } from "../db/repos/brief.ts";
import { now, ulid } from "../util/id.ts";

/**
 * 全书收官（大结局）。
 *
 * 自动巡航以前写到目标章数就停，目标章数之后什么都不做——用户看着「500/500 章写完」
 * 却停在半句话上，主线（系统、七片灵魂印记、回现实世界）根本没落地。
 *
 * 这里补上最后一环：
 *  1. 目标章数写完后问一次模型：主线到底收束没有？
 *  2. 没收束就落 1–3 章「大结局」章纲（is_finale = 1，章号接着目标章数往后排），
 *     交给现有写章链路照常写；
 *  3. 大结局章写完把项目标成 done。
 *
 * 代价只有一次结构化调用；判定为「已经收束」就什么都不做，行为与旧版一致。
 */

/** 一章大结局的落库字段（不含章号，章号由调用方按目标章数顺延） */
export interface FinaleChapterPlan {
  goal: string;
  scenes: string[];
  cast: string[];
  conflict: string;
  infoGain: string;
  hookText: string;
  mustHit: string[];
  continuityAnchor: string;
}

export interface FinalePlan {
  /** 需要补大结局吗 */
  needed: boolean;
  /** 判断理由（进 UI，让用户知道为什么多写了这几章） */
  reason: string;
  chapters: FinaleChapterPlan[];
}

export interface FinaleState {
  /** 已落库的大结局章号（升序） */
  idxs: number[];
  /** 首章章号 = 目标章数 + 1；没有大结局章时为 null */
  first: number | null;
  /** 全部大结局章都有正文 */
  written: boolean;
}

/** 大结局章最多几章：再多就不像收尾，像加戏 */
export const MAX_FINALE_CHAPTERS = 3;

const finaleChapterSchema = z.object({
  goal: z.string().trim().min(4).max(60),
  scenes: z.array(z.string().trim().min(2).max(80)).min(1).max(5),
  cast: z.array(z.string().trim().min(1).max(30)).max(12).default([]),
  conflict: z.string().trim().max(120).default(""),
  infoGain: z.string().trim().max(80).default(""),
  hookText: z.string().trim().max(160).default(""),
  mustHit: z.array(z.string().trim().min(2).max(60)).max(8).default([]),
  continuityAnchor: z.string().trim().max(100).default(""),
});

const finalePlanSchema = z.object({
  needed: z.boolean(),
  reason: z.string().trim().max(200).default(""),
  chapters: z.array(finaleChapterSchema).max(MAX_FINALE_CHAPTERS).default([]),
});

function clampChapterWords(n: number): number {
  return Math.round(Math.min(2500, Math.max(2000, n)));
}

/** 本书已落库的大结局章（升序章号） */
export function finaleIdxs(projectId: string, db: Db = ensureMigrated()): number[] {
  const rows = db
    .prepare(
      `SELECT chapter_idx AS idx FROM outline_chapter
        WHERE project_id = ? AND is_finale = 1 ORDER BY chapter_idx`,
    )
    .all(projectId) as unknown as { idx: number }[];
  return rows.map((r) => r.idx);
}

/** 大结局进度：给巡航/页面判断「还差几章收官」 */
export function finaleState(projectId: string, db: Db = ensureMigrated()): FinaleState {
  const idxs = finaleIdxs(projectId, db);
  if (idxs.length === 0) return { idxs, first: null, written: false };
  const placeholders = idxs.map(() => "?").join(",");
  const writtenRows = db
    .prepare(
      `SELECT COUNT(*) AS n FROM chapter
        WHERE project_id = ? AND chapter_idx IN (${placeholders}) AND word_count > 300`,
    )
    .get(projectId, ...idxs) as unknown as { n: number };
  return { idxs, first: idxs[0], written: Number(writtenRows?.n ?? 0) >= idxs.length };
}

/** 大结局章号区间（含首尾）；没有则是 null */
export function finaleRange(projectId: string, db: Db = ensureMigrated()): { from: number; to: number } | null {
  const idxs = finaleIdxs(projectId, db);
  if (idxs.length === 0) return null;
  return { from: idxs[0], to: idxs[idxs.length - 1] };
}

/** 已登记人物名（大结局不许凭空加人） */
function registeredNames(projectId: string, db: Db): string[] {
  const rows = db.prepare(`SELECT name FROM character WHERE project_id = ?`).all(projectId) as unknown as {
    name: string;
  }[];
  return rows.map((r) => r.name);
}

/**
 * 问一次模型：主线收束了吗？没收束给出 1–3 章大结局方案。
 * 失败/返回不可用时抛错，由调用方兜底成「不做收官」。
 */
export async function planFinale(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: { signal?: AbortSignal } = {},
): Promise<FinalePlan> {
  const project = db
    .prepare(`SELECT title, genre, sub_genre, target_chapters, chapter_words FROM project WHERE id = ?`)
    .get(projectId) as unknown as
    | { title: string; genre: string; sub_genre: string | null; target_chapters: number; chapter_words: number }
    | undefined;
  if (!project) throw new Error("项目不存在");

  const lastChapter = db
    .prepare(
      `SELECT chapter_idx AS idx, title, content, word_count FROM chapter
        WHERE project_id = ? ORDER BY chapter_idx DESC LIMIT 1`,
    )
    .get(projectId) as unknown as
    | { idx: number; title: string; content: string; word_count: number }
    | undefined;
  if (!lastChapter) throw new Error("还没有正文，先写完目标章数再判定收官");

  const lastSummary = db
    .prepare(
      `SELECT s.l1, s.l2 FROM chapter_summary s
         JOIN chapter c ON c.id = s.chapter_id
        WHERE c.project_id = ? AND c.chapter_idx = ?`,
    )
    .get(projectId, lastChapter.idx) as unknown as { l1: string | null; l2: string | null } | undefined;

  const book = db
    .prepare(`SELECT logline, theme, ending FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as { logline: string; theme: string; ending: string } | undefined;

  const detailRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as unknown as { detail_json: string } | undefined;
  let detail: { coreConflict?: string; protagonistArc?: string; readerPromise?: string } = {};
  try {
    detail = detailRow ? (JSON.parse(detailRow.detail_json) as typeof detail) : {};
  } catch {
    detail = {};
  }

  const lastVolume = db
    .prepare(
      `SELECT v.idx, v.title, v.from_chapter, v.to_chapter, v.goal,
              vo.core_conflict, vo.climax, vo.ending_state, vo.beats_json
         FROM outline_volume v
         LEFT JOIN volume_outline vo ON vo.project_id = v.project_id AND vo.volume_idx = v.idx
        WHERE v.project_id = ?
        ORDER BY v.idx DESC LIMIT 1`,
    )
    .get(projectId) as unknown as
    | {
        idx: number;
        title: string;
        from_chapter: number;
        to_chapter: number;
        goal: string | null;
        core_conflict: string | null;
        climax: string | null;
        ending_state: string | null;
        beats_json: string | null;
      }
    | undefined;

  const openForeshadows = db
    .prepare(
      `SELECT key, title, status FROM foreshadow
        WHERE project_id = ? AND status NOT IN ('paid_off','abandoned')
        ORDER BY CASE open_priority WHEN 'large' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, plant_chapter
        LIMIT 12`,
    )
    .all(projectId) as unknown as { key: string; title: string; status: string }[];

  const names = registeredNames(projectId, db);
  const protagonist = getProtagonistName(projectId, db);
  const budget = clampChapterWords(project.chapter_words);
  const tail = [...lastChapter.content].slice(-1500).join("");

  const system = [
    "你是这本书的总编，正在和作者一起决定连载怎么收尾。",
    "你的任务只有两件：判断主线收束没有；没收束就给出最多 3 章大结局方案。",
    "不许重写世界观，不许引入新地图、新势力、新人物解决旧问题。",
  ].join("\n");

  const user = [
    `书名《${project.title}》（${project.genre}${project.sub_genre ? `·${project.sub_genre}` : ""}），目标 ${project.target_chapters} 章，现在已经写到第 ${lastChapter.idx} 章。`,
    protagonist ? `主角：${protagonist}` : "",
    "",
    "【全书大纲】",
    `一句话故事：${book?.logline ?? "（缺）"}`,
    `主题：${book?.theme ?? "（缺）"}`,
    `结局方向：${book?.ending ?? "（缺）"}`,
    detail.coreConflict ? `核心冲突：${detail.coreConflict}` : "",
    detail.protagonistArc ? `主角弧：${detail.protagonistArc}` : "",
    "",
    "【末卷卷纲】",
    lastVolume
      ? [
          `第 ${lastVolume.idx} 卷《${lastVolume.title}》（${lastVolume.from_chapter}–${lastVolume.to_chapter} 章）`,
          lastVolume.goal ? `本卷目标：${lastVolume.goal}` : "",
          lastVolume.core_conflict ? `核心冲突：${lastVolume.core_conflict}` : "",
          lastVolume.climax ? `卷末高潮：${lastVolume.climax}` : "",
          lastVolume.ending_state ? `卷末状态（大纲计划）：${lastVolume.ending_state}` : "",
        ]
          .filter(Boolean)
          .join("\n")
      : "（没有卷纲）",
    "",
    "【未回收伏笔】",
    openForeshadows.length
      ? openForeshadows.map((f) => `- ${f.title || f.key}（${f.status}）`).join("\n")
      : "（没有登记，按正文判断）",
    "",
    "【已登记人物（大结局只能用这些人，可以不加新人）】",
    names.length ? names.slice(0, 40).join("、") : "（未登记）",
    "",
    `【最后一章的摘要】\n${[lastSummary?.l1, lastSummary?.l2].filter(Boolean).join("\n") || "（无摘要）"}`,
    "",
    `【最后一章的标题】\n${lastChapter.title}`,
    "",
    `【最后一章的结尾原文（判断它是不是停在一个「还有下一章」的悬念上）】\n${tail || "（空）"}`,
    "",
    "【怎么判 needed】",
    "needed=true：主线核心冲突还没解决，或者最后一章明显停在悬念/新麻烦/半句话上，或者结局方向里的关键事件（比如最终对决、回现实世界、救回某个人）还没发生。",
    "needed=false：主线已经解决、结局方向已经落地，或者最后一章本身就是在收尾。",
    "",
    "【输出格式】",
    `{"needed":true,"reason":"一句话说明为什么还没收束","chapters":[{"goal":"大结局·<短标题>：<这一章到底发生什么>","scenes":["场景1","场景2"],"cast":["已登记人物名"],"conflict":"核心阻力","infoGain":"读者新知道什么","hookText":"这一章要落在哪一句/哪个画面（最后一章写收尾画面，不要写悬念）","mustHit":["必须兑现的具体动作"],"continuityAnchor":"开头承接最后一章的哪件事"}]}`,
    "",
    "【硬规则】",
    `1. chapters 1–${MAX_FINALE_CHAPTERS} 章，按顺序把主线收干净；只有一章能收完就只给一章。`,
    "2. 每章 goal 必须以「大结局·」开头，短标题 4–10 字，且不得出现「第 X 章」这类稿务编号。",
    "3. cast 只能从已登记人物里挑；需要新人物出场就改用已有的人。",
    "4. 最后一章的 hookText 写「收尾画面/末句的意思」，不要写悬念；前面的章可以留一口气，但不能开新麻烦。",
    "5. 结局必须落地【结局方向】里的事件，顺序不要颠倒，也不要在中途把主线草草交代掉。",
  ]
    .filter(Boolean)
    .join("\n");

  const cfg = requireLlm(db);
  // 收官判定是一次性的大调用（长 prompt + 三章方案），线上出现过 180s 超时后
  // 整次巡航就白白结束、书永远停在第 500 章。这里单个请求给到 300s，
  // 并且瞬时失败（超时/空响应/网络抖动）自动再试一次：收官只判一次，值得等。
  let plan: z.infer<typeof finalePlanSchema> | null = null;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 2 && !plan; attempt++) {
    try {
      const { value } = await callJson({
        cfg,
        system,
        user,
        schema: finalePlanSchema,
        stage: "finale.plan",
        maxTokens: 2400,
        temperature: attempt === 1 ? 0.5 : 0.35,
        timeoutMs: 300_000,
        signal: opts.signal,
      });
      plan = value as z.infer<typeof finalePlanSchema>;
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) throw e;
      if (attempt < 2) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 4_000);
          opts.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        if (opts.signal?.aborted) throw e;
      }
    }
  }
  if (!plan) throw lastErr instanceof Error ? lastErr : new Error("收官判定失败");

  const chapters = plan.needed ? normalizeFinaleChapters(plan.chapters, names, budget) : [];
  return {
    needed: plan.needed && chapters.length > 0,
    reason: plan.reason || (plan.needed ? "主线还没收束" : "主线已经收束"),
    chapters,
  };
}

/** 兜一层：模型给的东西不齐时补默认值；cast 只留已登记人物 */
function normalizeFinaleChapters(
  chapters: FinaleChapterPlan[],
  names: string[],
  budget: number,
): FinaleChapterPlan[] {
  const known = new Set(names);
  return chapters.slice(0, MAX_FINALE_CHAPTERS).map((c, i) => {
    const cast = c.cast.filter((n) => known.has(n)).slice(0, 12);
    const goal = c.goal.startsWith("大结局") ? c.goal : `大结局·第 ${i + 1} 段落：${c.goal}`;
    return {
      goal: goal.slice(0, 60),
      scenes: c.scenes.length ? c.scenes.slice(0, 5) : [`${goal.slice(0, 20)}的场景`],
      cast: cast.length ? cast : [],
      conflict: c.conflict.slice(0, 120),
      infoGain: c.infoGain.slice(0, 80),
      hookText: c.hookText.slice(0, 160),
      mustHit: c.mustHit.slice(0, 8),
      continuityAnchor: c.continuityAnchor.slice(0, 100),
    };
  });
}

/**
 * 把大结局方案落成章纲：章号从 target + 1 起顺延，标记 is_finale = 1。
 * 返回落库的章号（升序）。已有大结局章时直接复用，不重复生成。
 */
export function writeFinaleOutlines(
  projectId: string,
  plan: FinalePlan,
  db: Db = ensureMigrated(),
): number[] {
  if (!plan.needed || plan.chapters.length === 0) return [];
  const existing = finaleIdxs(projectId, db);
  if (existing.length > 0) {
    // 大结局章已经落了正文：章纲以成稿为准，不再改
    const texted = db
      .prepare(
        `SELECT COUNT(*) AS n FROM chapter
          WHERE project_id = ? AND word_count > 300
            AND chapter_idx IN (${existing.map(() => "?").join(",")})`,
      )
      .get(projectId, ...existing) as unknown as { n: number };
    if (texted.n > 0) return existing;
    // 只有章纲没有正文：按这次的新方案重排（删掉旧的未落字方案）
    db.prepare(`DELETE FROM outline_chapter WHERE project_id = ? AND is_finale = 1`).run(projectId);
  }

  const project = db
    .prepare(`SELECT target_chapters, chapter_words FROM project WHERE id = ?`)
    .get(projectId) as unknown as { target_chapters: number; chapter_words: number } | undefined;
  if (!project) throw new Error("项目不存在");

  const lastVolume = db
    .prepare(`SELECT idx FROM outline_volume WHERE project_id = ? ORDER BY idx DESC LIMIT 1`)
    .get(projectId) as unknown as { idx: number } | undefined;
  const volumeIdx = lastVolume?.idx ?? 1;
  const budget = clampChapterWords(project.chapter_words);

  const ins = db.prepare(
    `INSERT INTO outline_chapter
       (id, project_id, chapter_idx, volume_idx, source, status, goal, scenes_json, cast_json,
        conflict, info_gain, hook_type, hook_text, foreshadow_ops_json, must_hit_json,
        continuity_anchor, word_budget, edited_by, is_finale, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'planned', 'planned', ?, ?, ?, ?, ?, '收官', ?, '[]', ?, ?, ?, 'ai', 1, ?, ?)
     ON CONFLICT(project_id, chapter_idx) DO UPDATE SET
       goal = excluded.goal, scenes_json = excluded.scenes_json, cast_json = excluded.cast_json,
       conflict = excluded.conflict, info_gain = excluded.info_gain,
       hook_type = excluded.hook_type, hook_text = excluded.hook_text,
       must_hit_json = excluded.must_hit_json, continuity_anchor = excluded.continuity_anchor,
       word_budget = excluded.word_budget, is_finale = 1, updated_at = excluded.updated_at`,
  );

  const t = now();
  const idxs: number[] = [];
  db.exec("BEGIN");
  try {
    plan.chapters.slice(0, MAX_FINALE_CHAPTERS).forEach((c, i) => {
      const idx = project.target_chapters + 1 + i;
      ins.run(
        ulid(),
        projectId,
        idx,
        volumeIdx,
        c.goal,
        JSON.stringify(c.scenes),
        JSON.stringify(c.cast),
        c.conflict,
        c.infoGain,
        c.hookText,
        JSON.stringify(c.mustHit),
        c.continuityAnchor,
        budget,
        t,
        t,
      );
      idxs.push(idx);
    });
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return idxs;
}

/** 大结局全部写完：把项目状态标成 done（只标一次） */
export function markProjectDone(projectId: string, db: Db = ensureMigrated()): void {
  db.prepare(`UPDATE project SET status = 'done', updated_at = ? WHERE id = ? AND status != 'done'`).run(
    now(),
    projectId,
  );
}

/** 大结局章是不是「最后一章」（只有最后一章才要求彻底收束，中途的还可以留一口气） */
export function isLastFinale(projectId: string, chapterIdx: number, db: Db = ensureMigrated()): boolean {
  const idxs = finaleIdxs(projectId, db);
  return idxs.length > 0 && idxs[idxs.length - 1] === chapterIdx;
}
