import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import { renderStageSkills } from "../skills/loader.ts";
import { MAX_TARGET } from "../chapters/budget.ts";
import { renderCraftForProject } from "../craft/retrieval.ts";
import { renderVolumeBridge } from "./bridge.ts";
import { getProject } from "../db/repos/project.ts";
import { getProtagonistName } from "../db/repos/brief.ts";
import { genreContract } from "../recipes/context.ts";
import { hookTypeSchema } from "../opening/plan.ts";
import { foreshadowActionSchema } from "../schema/tolerant.ts";
import { recordWatchHashes } from "../stages/state.ts";
import { generateVolumeOutline } from "./generate.ts";
import { chapterAlignmentIssues, type BeatRange } from "./align.ts";
import type { BookOutlineDetail } from "./generate.ts";
import { registerOutlineForeshadows, syncForeshadowStatus } from "./foreshadowSync.ts";
import { syncStoryFacts } from "../story/facts.ts";
import {
  chapterContractSchema,
  getContract,
  markContractStale,
  persistContract,
  renderBookContract,
  renderVolumeContract,
  validateChapterContracts,
  reconcileChapterStates,
  renderChapterPlan,
  type BookContract,
  type ChapterContract,
  type ChapterContractInput,
  type VolumeContract,
} from "./contract.ts";
import { refreshContracts } from "./contractRefresh.ts";
import { cleanChapterTitle } from "../chapters/title.ts";
import { titleRulesForProject } from "../samples/store.ts";

export const chapterSchema = z.object({
  chapterIdx: z.number().int().min(1),
  goal: z.string().min(4).max(40),
  /** 章节标题：通俗短句，写正文时直接用作 chapter.title（不再从 goal 里硬切） */
  title: z.string().max(20).catch(""),
  scenes: z.array(z.string().min(2).max(60)).min(1).max(6),
  cast: z.array(z.string().min(1).max(20)).max(12),
  conflict: z.string().min(4).max(80),
  // 下面这些是「写得不够好」的字段，不是「内容错」：用 catch 给兜底值，别为一个缺字段
  // 把整批 10 章打回、重试三次、一章都落不了库（曾因 chapters.9.wordBudget: Required 卡死）。
  infoGain: z.string().min(2).max(60).catch("推进主线"),
  hookType: hookTypeSchema,
  hookText: z.string().min(2).max(120).catch("一个问题悬在半空"),
  hasPayoff: z.boolean().catch(false),
  payoffType: z.string().max(30).optional(),
  foreshadowOps: z
    .array(z.object({ key: z.string().min(2).max(30), action: foreshadowActionSchema }))
    .max(32)
    .optional(),
  mustHit: z.array(z.string().min(2).max(40)).max(8).catch([]),
  /** 本章开头承接上一章的具体动作/问题/情绪 */
  continuityAnchor: z.string().min(2).max(80).optional(),
  /** 本章结束时的设定状态：数值/物品/阶位/倒计时，供下一章对账 */
  stateAfter: chapterContractSchema.optional(),
  /** 只是占位，落库前会被项目单章字数覆盖，所以缺了也能兜底 */
  wordBudget: z.number().int().min(200).max(MAX_TARGET).catch(2200),
});

const batchSchema = z.object({ chapters: z.array(chapterSchema).min(1).max(12) });

export type ChapterOutlineItem = z.infer<typeof chapterSchema>;

export interface BatchIssue {
  level: "error" | "warn";
  chapterIdx: number;
  message: string;
}

/** 批量章纲的 4 条硬校验：一次排 10 章后统一跑，任一 error 整批打回 */
export function validateChapterBatch(items: ChapterOutlineItem[], dueForeshadows: { key: string; due: number }[]): BatchIssue[] {
  const out: BatchIssue[] = [];
  const sorted = [...items].sort((a, b) => a.chapterIdx - b.chapterIdx);

  // 4 目标重复（相邻比较 + 全局短句重复）
  const seen = new Map<string, number>();
  for (const c of sorted) {
    const norm = c.goal.replace(/[，。、；\s]/g, "");
    const prev = seen.get(norm);
    if (prev !== undefined) {
      out.push({ level: "error", chapterIdx: c.chapterIdx, message: `目标与第 ${prev} 章重复：「${c.goal}」` });
    } else seen.set(norm, c.chapterIdx);
  }

  // 1 连续 3 章无爽点
  for (let i = 2; i < sorted.length; i++) {
    const win = sorted.slice(i - 2, i + 1);
    if (win.every((c) => !c.hasPayoff)) {
      out.push({
        level: "error",
        chapterIdx: sorted[i].chapterIdx,
        message: `第 ${win[0].chapterIdx}–${win[2].chapterIdx} 章连续 3 章没有爽点`,
      });
    }
  }

  // 2 连续 3 章断章同式
  for (let i = 2; i < sorted.length; i++) {
    const win = sorted.slice(i - 2, i + 1);
    if (win[0].hookType === win[1].hookType && win[1].hookType === win[2].hookType) {
      out.push({
        level: "error",
        chapterIdx: sorted[i].chapterIdx,
        message: `第 ${win[0].chapterIdx}–${win[2].chapterIdx} 章断章都是「${win[0].hookType}」`,
      });
    }
  }

  // 3 到期伏笔必须有回收：生成阶段按警告提示，避免整批章纲卡死；
  // 真正未回收会在检测页的本地检查里作为「到期未回收」报出来。
  for (const f of dueForeshadows) {
    const hit = sorted.find((c) => c.foreshadowOps?.some((o) => o.key === f.key && o.action === "payoff"));
    if (!hit) {
      out.push({
        level: "warn",
        chapterIdx: f.due,
        message: `伏笔「${f.key}」应在第 ${f.due} 章前回收，但本批没有安排 payoff`,
      });
    }
  }

  return out;
}

export interface ChapterOutlinesState {
  total: number;
  planned: number;
  /** 大结局章（排在目标章数之后，只有收官时才存在） */
  finale: { from: number; to: number; written: boolean } | null;
  volumes: { idx: number; title: string; from: number; to: number }[];
  items: {
    chapterIdx: number;
    volumeIdx: number;
    source: string;
    status: string;
    goal: string;
    hookType: string | null;
    hookText: string | null;
    hasPayoff: boolean;
    generatedAt: number | null;
    scenes: string[];
    cast: string[];
    conflict: string | null;
    infoGain: string | null;
    continuityAnchor: string | null;
    wordBudget: number;
    payoffType: string | null;
    wordCount: number;
    isFinale: boolean;
    settleStatus: string | null;
  }[];
}

export function getChapterOutlines(projectId: string, db: Db = ensureMigrated()): ChapterOutlinesState {
  const vols = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as unknown as { idx: number; title: string; from_chapter: number; to_chapter: number }[];
  const rows = db
    .prepare(
      `SELECT oc.chapter_idx, oc.volume_idx, oc.source, oc.status, oc.goal,
              oc.hook_type, oc.hook_text, oc.must_hit_json, oc.scenes_json, oc.cast_json,
              oc.conflict, oc.info_gain, oc.continuity_anchor, oc.word_budget, oc.is_finale,
              COALESCE(c.word_count, 0) AS word_count,
              cs.status AS settle_status,
              (SELECT cv.created_at
                 FROM chapter_version cv
                 JOIN chapter ch ON ch.id = cv.chapter_id
                WHERE ch.project_id = oc.project_id
                  AND ch.chapter_idx = oc.chapter_idx
                  AND cv.source = 'gen'
                ORDER BY cv.version DESC LIMIT 1) AS generated_at
         FROM outline_chapter oc
         LEFT JOIN chapter c ON c.project_id = oc.project_id AND c.chapter_idx = oc.chapter_idx
         LEFT JOIN chapter_settle cs ON cs.project_id = oc.project_id AND cs.chapter_idx = oc.chapter_idx
        WHERE oc.project_id = ?
        ORDER BY oc.chapter_idx`,
    )
    .all(projectId) as unknown as {
    chapter_idx: number;
    volume_idx: number;
    source: string;
    status: string;
    goal: string;
    hook_type: string | null;
    hook_text: string | null;
    must_hit_json: string;
    scenes_json: string | null;
    cast_json: string | null;
    conflict: string | null;
    info_gain: string | null;
    continuity_anchor: string | null;
    word_budget: number;
    word_count: number;
    is_finale: number;
    settle_status: string | null;
    generated_at: number | null;
  }[];

  const parseArr = (s: string | null): string[] => {
    if (!s) return [];
    try {
      const v = JSON.parse(s) as unknown;
      return Array.isArray(v) ? (v as string[]) : [];
    } catch {
      return [];
    }
  };

  // 黄金三章的 scenes_json 存的是节拍对象，不是字符串；统一转成可读文本
  const parseScenes = (s: string | null): string[] => {
    if (!s) return [];
    try {
      const v = JSON.parse(s) as unknown;
      if (!Array.isArray(v)) return [];
      return v
        .map((x) => {
          if (typeof x === "string") return x;
          if (x && typeof x === "object") {
            const o = x as { beat?: string; goal?: string; conflict?: string; budget?: number };
            return [o.beat ? `[${o.beat}]` : "", o.goal ?? "", o.conflict ? `阻力：${o.conflict}` : ""]
              .filter(Boolean)
              .join(" ");
          }
          return String(x);
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const finaleRows = rows.filter((r) => r.is_finale === 1);
  return {
    total: (db.prepare(`SELECT target_chapters AS t FROM project WHERE id = ?`).get(projectId) as unknown as { t: number })?.t ?? 0,
    planned: rows.length,
    finale: finaleRows.length
      ? {
          from: finaleRows[0].chapter_idx,
          to: finaleRows[finaleRows.length - 1].chapter_idx,
          written: finaleRows.every((r) => r.word_count > 300),
        }
      : null,
    volumes: vols.map((v) => ({ idx: v.idx, title: v.title, from: v.from_chapter, to: v.to_chapter })),
    items: rows.map((r) => {
      const payoffType = /爽点：([^"\]\s]+)/.exec(r.must_hit_json)?.at(1) ?? null;
      return {
        chapterIdx: r.chapter_idx,
        volumeIdx: r.volume_idx,
        source: r.source,
        status: r.status,
        goal: r.goal,
        hookType: r.hook_type,
        hookText: r.hook_text,
        hasPayoff: /爽点|payoff|打脸|小胜|胜利/.test(r.must_hit_json + r.goal),
        generatedAt: r.generated_at ?? null,
        scenes: parseScenes(r.scenes_json),
        cast: parseArr(r.cast_json),
        conflict: r.conflict,
        infoGain: r.info_gain,
        continuityAnchor: r.continuity_anchor,
        wordBudget: r.word_budget,
        payoffType,
        wordCount: r.word_count,
        isFinale: r.is_finale === 1,
        settleStatus: r.settle_status,
      };
    }),
  };
}

function volumeOf(chapterIdx: number, vols: { idx: number; from_chapter: number; to_chapter: number }[]): number {
  const hit = vols.find((v) => chapterIdx >= v.from_chapter && chapterIdx <= v.to_chapter);
  return hit?.idx ?? 1;
}

export async function generateChapterOutlines(
  projectId: string,
  range: { from: number; to: number },
  db: Db = ensureMigrated(),
  onProgress?: (p: { message: string; done?: number; total?: number }) => void,
  signal?: AbortSignal,
): Promise<{ generated: number; issues: BatchIssue[] }> {
  const cfg = requireLlm(db);
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");
  // 单章字数以项目配置为准：模型给的 wordBudget 经常是 2800/3300，
  // 和「2000–2500」硬门禁对不上，会把每章都判成字数不合格。
  const chapterBudget = Math.round(Math.min(2500, Math.max(2000, project.chapter_words)));
  const contract = genreContract(projectId, db);
  const protagonistName = getProtagonistName(projectId, db);

  const bookRow = db
    .prepare(`SELECT logline, theme, ending, acts_json FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as
    | { logline: string; theme: string; ending: string; acts_json: string }
    | undefined;
  const bookDetailRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as unknown as { detail_json: string } | undefined;
  let bd: BookOutlineDetail | null = null;
  try {
    bd = bookDetailRow ? (JSON.parse(bookDetailRow.detail_json) as BookOutlineDetail) : null;
  } catch {
    bd = null;
  }
  const bookText = bookRow
    ? [
        `一句话故事：${bookRow.logline}`,
        `核心冲突：${bd?.coreConflict ?? "（未填）"}`,
        `主角弧：${bd?.protagonistArc ?? "（未填）"}`,
        `世界赌注：${bd?.worldStakes ?? "（未填）"}`,
        `结局方向：${bookRow.ending}`,
        bd && bd.taboos.length ? `全书禁忌：${bd.taboos.join("；")}` : "",
        bd && bd.subplots.length
          ? `全书支线：${bd.subplots.map((s) => `${s.name}（${s.setup}→${s.payoff}）`).join("；")}`
          : "",
        bd && bd.turningPoints.length
          ? `全书转折点：${bd.turningPoints.map((x) => `第${x.volumeIdx}卷 ${x.event}`).join("；")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "（旧版大纲，没有独立全书大纲；按卷骨架执行）";

  const loadVols = () =>
    db
      .prepare(
        `SELECT v.idx, v.title, v.from_chapter, v.to_chapter, v.goal, v.climax_json,
                vo.goal AS detail_goal, vo.core_conflict AS detail_conflict,
                vo.climax AS detail_climax, vo.beats_json AS detail_beats_json,
                CASE WHEN vo.volume_idx IS NOT NULL
                       OR (v.climax_json IS NOT NULL AND v.climax_json NOT IN ('', '{}'))
                       OR (v.beats_json IS NOT NULL AND v.beats_json NOT IN ('', '[]'))
                     THEN 1 ELSE 0 END AS has_detail
           FROM outline_volume v
           LEFT JOIN volume_outline vo ON vo.project_id = v.project_id AND vo.volume_idx = v.idx
          WHERE v.project_id = ? ORDER BY v.idx`,
      )
      .all(projectId) as unknown as {
      idx: number;
      title: string;
      from_chapter: number;
      to_chapter: number;
      goal: string;
      climax_json: string | null;
      detail_goal: string | null;
      detail_conflict: string | null;
      detail_climax: string | null;
      detail_beats_json: string | null;
      has_detail: number;
    }[];
  let vols = loadVols();
  if (vols.length === 0) throw new Error("还没有卷骨架，先生成全书大纲");

  const foreshadows = db
    .prepare(`SELECT key, plant_chapter, due_chapter FROM foreshadow WHERE project_id = ? ORDER BY due_chapter`)
    .all(projectId) as unknown as { key: string; plant_chapter: number; due_chapter: number | null }[];

  // 每卷的关键节拍：章纲要和它对齐，否则容易出现「凑章数」的日常章
  const beatRanges: BeatRange[] = (
    db
      .prepare(
        `SELECT v.from_chapter AS f, v.to_chapter AS t, o.beats_json AS beats
           FROM outline_volume v
           LEFT JOIN volume_outline o ON o.project_id = v.project_id AND o.volume_idx = v.idx
          WHERE v.project_id = ?`,
      )
      .all(projectId) as { f: number; t: number; beats: string | null }[]
  )
    .map((r) => {
      let text = "";
      try {
        const beats = JSON.parse(r.beats ?? "[]") as { title?: string; summary?: string }[];
        text = beats.map((b) => `${b.title ?? ""} ${b.summary ?? ""}`).join("｜");
      } catch {
        text = "";
      }
      return { from: r.f, to: r.t, text };
    })
    .filter((b) => b.text.trim().length > 0);

  const from = Math.max(1, Math.min(range.from, range.to));
  const to = Math.max(from, Math.max(range.from, range.to));

  // 到达卷末自动换卷：区间跨到的卷如果还没有卷纲，先补卷纲再排章纲
  const missing = vols.filter((v) => v.to_chapter >= from && v.from_chapter <= to && !v.has_detail);
  if (missing.length > 0) {
    for (const v of missing) {
      await generateVolumeOutline(projectId, v.idx, db);
    }
    vols = loadVols();
  }

  const batchSize = 10;
  const totalChapters = to - from + 1;
  let generated = 0;
  const allIssues: BatchIssue[] = [];
  onProgress?.({ message: `准备生成第 ${from}–${to} 章章纲`, done: 0, total: totalChapters });

  for (let start = from; start <= to; start += batchSize) {
    if (signal?.aborted) throw new Error("已停止");
    const end = Math.min(to, start + batchSize - 1);
    const wanted = Array.from({ length: end - start + 1 }, (_, i) => start + i);
    onProgress?.({ message: `正在生成第 ${start}–${end} 章…`, done: generated, total: totalChapters });

    const existing = db
      .prepare(`SELECT chapter_idx, goal FROM outline_chapter WHERE project_id = ? AND chapter_idx BETWEEN ? AND ? AND source != 'opening'`)
      .all(projectId, start, end) as unknown as { chapter_idx: number; goal: string }[];

    const volText = vols
      .filter((v) => v.to_chapter >= start && v.from_chapter <= end)
      .map((v) => {
        let climax = v.detail_climax ?? "";
        if (!climax) {
          try {
            climax = (JSON.parse(v.climax_json ?? "{}") as { climax?: string }).climax ?? "";
          } catch {
            climax = "";
          }
        }
        let beats = "";
        try {
          const list = JSON.parse(v.detail_beats_json ?? "[]") as { title?: string; summary?: string }[];
          beats = list
            .slice(0, 4)
            .map((b) => [b.title, b.summary].filter(Boolean).join("："))
            .filter(Boolean)
            .join(" → ");
        } catch {
          beats = "";
        }
        const goal = v.detail_goal || v.goal;
        return [
          `第 ${v.idx} 卷《${v.title}》（${v.from_chapter}–${v.to_chapter} 章）：目标 ${goal}`,
          v.detail_conflict ? `核心冲突 ${v.detail_conflict}` : "",
          beats ? `关键节拍 ${beats}` : "",
          `卷末高潮 ${climax}`,
        ]
          .filter(Boolean)
          .join("｜");
      })
      .join("\n");

    const dueHere = foreshadows
      .filter((f) => f.due_chapter != null && f.due_chapter >= start && f.due_chapter <= end)
      .map((f) => ({ key: f.key, due: f.due_chapter as number }));
    const plantHere = foreshadows
      .filter((f) => f.plant_chapter >= start && f.plant_chapter <= end)
      .map((f) => ({ key: f.key, at: f.plant_chapter }));

    const prev = start > 1
      ? (db
          .prepare(
            `SELECT c.content, s.l1, s.l2, oc.goal AS outline_goal, oc.hook_type, oc.hook_text
               FROM outline_chapter oc
               LEFT JOIN chapter c ON c.project_id = oc.project_id AND c.chapter_idx = oc.chapter_idx
               LEFT JOIN chapter_summary s ON s.chapter_id = c.id
              WHERE oc.project_id = ? AND oc.chapter_idx = ?`,
          )
          .get(projectId, start - 1) as unknown as
          | {
              content: string | null;
              l1: string | null;
              l2: string | null;
              outline_goal: string | null;
              hook_type: string | null;
              hook_text: string | null;
            }
          | undefined)
      : undefined;
    const prevText = prev
      ? [
          prev.outline_goal ? `章纲目标：${prev.outline_goal}` : "",
          prev.hook_type ? `章纲断章：${prev.hook_type}${prev.hook_text ? `——「${prev.hook_text}」` : ""}` : "",
          prev.l1 ? `上一章摘要：${prev.l1}` : "",
          prev.l2 ? `上一章详细摘要：${prev.l2}` : "",
          prev.content ? `上一章正文末尾：${prev.content.slice(-700)}` : "",
        ]
          .filter(Boolean)
          .join("\n")
      : "（第一章，无上一章）";

    const bookContract = getContract<BookContract>(projectId, "book", 0, db)?.value ?? null;
    const startVolume = volumeOf(start, vols);
    // 本批第一章如果正好是新一卷的开头，必须让模型看到上一卷怎么收的（跨卷最容易断层）
    const prevVolume = start > 1 ? volumeOf(start - 1, vols) : null;
    const crossVolumeText =
      startVolume && prevVolume && startVolume !== prevVolume ? renderVolumeBridge(projectId, startVolume, db) : "";
    const volumeContract = startVolume ? getContract<VolumeContract>(projectId, "volume", startVolume, db)?.value ?? null : null;
    const prevContract = start > 1 ? getContract<ChapterContract>(projectId, "chapter", start - 1, db)?.value ?? null : null;

    const userBase = [
      `书名：${project.title}｜${project.channel} · ${project.genre}`,
      protagonistName ? `主角姓名（必须原样使用，不得改名）：${protagonistName}` : "",
      `本次区间：第 ${start}–${end} 章（共 ${wanted.length} 章，必须一章不漏）`,
      "",
      contract,
      "",
      "【全书大纲 · 必须对齐】",
      bookText,
      "",
      bookContract ? renderBookContract(bookContract) : "",
      "",
      volumeContract ? renderVolumeContract(volumeContract, startVolume ?? 0) : "",
      "",
      // 章纲照着卷纲的收支计划走，就不会出现「数值凭空变、却没写收支」这类硬错。
      volumeContract ? renderChapterPlan(volumeContract, start, end) : "",
      "",
      prevContract
        ? `【上一章结束状态 · 本章起点必须与它衔接】\n${prevContract.numbersAfter.map((n) => `${n.metric}=${n.value}`).join("；")}${
            prevContract.itemsAfter?.length ? `；物品：${prevContract.itemsAfter.map((i) => `${i.name}=${i.status}`).join("、")}` : ""
          }${prevContract.timeLeftAfter?.length ? `；倒计时：${prevContract.timeLeftAfter.map((t) => `${t.what}=${t.at}`).join("、")}` : ""}`
        : "",
      "",
      "【世界硬约束】",
      project.world_digest ?? "（无）",
      "",
      "【本区间涉及的卷】",
      volText,
      "",
      "【上一章 · 必须承接】",
      prevText,
      "",
      crossVolumeText,
      "",
      plantHere.length
        ? `【本区间必须埋下的伏笔 · foreshadowOps 里 key 原样照抄，写清在第几章 plant】\n${plantHere
            .map((f) => `- ${f.key}（第 ${f.at} 章埋）`)
            .join("\n")}`
        : "",
      dueHere.length ? `【本区间必须回收的伏笔】\n${dueHere.map((f) => `- ${f.key}（第 ${f.due} 章前）`).join("\n")}` : "",
      existing.length ? `【已存在的章纲（不要重写这些章）】\n${existing.map((e) => `- 第${e.chapter_idx}章：${e.goal}`).join("\n")}` : "",
      "",
      `请输出第 ${start}–${end} 章的章纲。`,
    ]
      .filter(Boolean)
      .join("\n");

    // 写作知识库：章纲阶段取钩子/节奏/爽点排布相关方法论
    const craftText = await renderCraftForProject(
      projectId,
      "chapter.outline",
      [project.genre, volText.slice(0, 120), prevText.slice(0, 240)].filter(Boolean).join(" "),
      db,
      700,
    );

    const titleRules = titleRulesForProject(projectId, db);
    const systemPrompt = [
      "你是这本书的细纲作者。把给定的章号区间排成章纲。",
      "只输出 JSON。",
      "",
      "【硬规则】",
      "1. 每章必须有 goal（一句话，不能与其它章重复）、2–5 个 scenes、conflict、infoGain、hookType + hookText、mustHit（1–6 条具体动作）。",
      "2. 每 2 章至少一章 hasPayoff=true（番茄档），并在 payoffType 里写清是什么爽点。",
      "3. 连续 3 章不得使用同一种 hookType。",
      "4. 到期伏笔必须在本批安排 payoff。",
      "5. cast 只能使用已登记的人物名。",
      "6. 不得新增与设定冲突的势力、地名。",
      "7. wordBudget 可以省略（服务端按项目单章字数统一覆盖，不要自己算）。",
      "8. 必须遵守下方【题材契约】：章纲不能把题材改成别的类型，也不能写契约禁忌里的桥段。",
      "9. 每章必须承接上一章：本批第一章要接住【上一章】的结尾/钩子；批内每一章要接住前一章的 hookText。continuityAnchor 写清本章开头承接的具体动作/问题/情绪。",
      "10. 章纲必须服务【全书大纲】的核心冲突、主角弧与世界赌注；不能提前解决全书高潮，不能违背全书禁忌。",
      "11. 如果给了「主角姓名」，章纲的 goal / cast / mustHit 必须原样使用该姓名，不得改名。",
      "12. 每章必须写 stateAfter：本章结束时仍在变化的数值（numbersAfter）、物品状态（itemsAfter）、阶位（rankAfter）、倒计时（timeLeftAfter）、任务推进（taskProgress）。它是下一章的起点，必须与【上一章结束状态】衔接；数值变化必须在 mustHit/scenes 里写清收支来源。",
      "12b. taskProgress 里同一任务只允许「完成」一次：上一章已经 done 的任务，本章若没有再完成就别再写 done（写 open，或干脆不写这条）；确实要再完成一次，必须在本章 mustHit 里写明「任务如何重新开启」。同一个任务连续两章都写 done，会被判成任务重复完成。物品同理：本章没写拿回/修复，就别把 used/destroyed 改回 held。",
      "13. 数值只能来自【全书设定契约】与【本卷设定契约】，不得超出本卷起止区间；倒计时只能减少，除非写明重置原因。",
      "13b. 数值增减只能发生在【本卷收支计划】列出的章：没列到的章 numbersAfter 必须与上一章相同；写了增减的章，必须在 mustHit 里写清「谁给的 / 为什么扣」。物品从 used/destroyed 变回 held，必须在本章写清是怎么拿回或修好的（计划里没有就别改状态）。",
      "14. 如果本批第一章是新一卷的开头，前两章必须先接住【上一卷怎么收的】里的卷末状态、留给下一卷的钩子与未收回的伏笔；换世界型题材还要交代原主身份、本轮任务与上个世界的遗留。",
      "15. 每章必须给 title（章节标题），按下面【章节标题规则】写；title 会被直接印在目录和阅读器上，不能用「一句话目标」代替。",
      "",
      "【章节标题规则】",
      titleRules,
      "",
      "【输出格式 · 只输出 chapters 这一个键】",
      '{"chapters":[{"chapterIdx":4,"title":"她认出了我是谁","goal":"一句话目标","scenes":["场景1","场景2"],"cast":["已登记人物名"],"conflict":"核心阻力","infoGain":"读者新知道什么","hookType":"话说一半|门被推开|东西到手但不对|反常识画面|身份揭穿一半|时间压力","hookText":"章末那一句","hasPayoff":true,"payoffType":"打脸","foreshadowOps":[{"key":"线索","action":"plant|advance|payoff"}],"mustHit":["必须兑现的具体动作"],"continuityAnchor":"开头承接上一章的哪件事","stateAfter":{"numbersAfter":[{"metric":"积分","value":800}],"itemsAfter":[{"name":"关键物品","status":"held"}],"rankAfter":"外门","timeLeftAfter":[{"what":"倒计时","at":"25:00"}],"advances":"主角用掉了最后一次保命符","taskProgress":[{"key":"清算周海","status":"open"}]},"wordBudget":2300}]}',
      "chapters 必须是数组，每章一个对象，不能只写章号。",
      "",
      renderStageSkills("chapter.outline"),
      ...(craftText ? ["", craftText] : []),
    ].join("\n");

    let items: ChapterOutlineItem[] = [];
    let issues: BatchIssue[] = [];
    let lastReason = "";
    const alignErrorMsgs = new Set<string>();

    // 内容不合格（不是网络错误）时自动重试：把具体问题回喂模型重新排这一批。
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { value } = await callJson({
          cfg,
          schema: batchSchema,
          stage: `chapter.outline.${start}-${end}`,
          maxTokens: 8192,
          temperature: 0.8,
          repairs: attempt === 0 ? 3 : 1,
          signal,
          system: systemPrompt,
          user:
            userBase +
            (lastReason
              ? `\n\n【上一批不合格原因 · 必须全部修掉】\n${lastReason}\n请重新输出这一批完整章纲，修掉以上问题，不要解释。`
              : ""),
          onUsage: (u) => {
            db.prepare(
              `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
               VALUES (?, ?, ?, ?, 'json', ?, ?, ?, 1, ?)`,
            ).run(ulid(), projectId, `chapter.outline.${start}-${end}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
          },
        });

        items = value.chapters
          .filter((c) => c.chapterIdx >= start && c.chapterIdx <= end)
          .map((c) => ({
            ...c,
            // mustHit 兜底成目标本身，避免空数组在后续拼装里丢字段
            mustHit: c.mustHit.length ? c.mustHit : [c.goal],
          }));
        issues = validateChapterBatch(items, dueHere);
        // 模型偶尔在 stateAfter 里自造契约外的指标（如「协议拒绝次数」）。这类数值没有全书
        // 基线可对账，留着只会污染下一章起点，直接剔除并提示，而不是让整批章纲失败。
        const knownMetrics = new Set<string>([
          ...(bookContract?.metrics ?? []).map((m) => m.name),
          ...(volumeContract?.numbers ?? []).map((n) => n.metric),
        ]);
        for (const c of items) {
          const nums = c.stateAfter?.numbersAfter;
          if (!nums?.length) continue;
          const kept = nums.filter((n) => knownMetrics.size === 0 || knownMetrics.has(n.metric));
          const dropped = nums.filter((n) => !kept.includes(n));
          if (dropped.length === 0) continue;
          c.stateAfter = { ...c.stateAfter, numbersAfter: kept };
          for (const d of dropped) {
            issues.push({
              level: "warn",
              chapterIdx: c.chapterIdx,
              message: `数值「${d.metric}」不在全书契约里，已忽略（如需跟踪请先补进全书契约）`,
            });
          }
        }
        // 数值/物品按卷纲收支计划拉直：模型凭空加减、或把用掉的东西又写成「持有」，
        // 都在这里按计划改回来，而不是让整批章纲重试三次、一章落不了库。
        const reconciled = reconcileChapterStates(
          items.map((c) => ({
            ...(c.stateAfter ?? { numbersAfter: [] }),
            chapterIdx: c.chapterIdx,
            goal: c.goal,
            scenes: c.scenes,
            conflict: c.conflict,
            infoGain: c.infoGain,
            mustHit: c.mustHit,
            hookText: c.hookText,
          })),
          { volume: volumeContract, prev: prevContract, from: start, to: end, book: bookContract },
        );
        {
          const byIdx = new Map(reconciled.items.map((x) => [x.chapterIdx, x]));
          for (const c of items) {
            const fixed = byIdx.get(c.chapterIdx);
            if (!fixed || !c.stateAfter) continue;
            c.stateAfter = {
              ...c.stateAfter,
              numbersAfter: fixed.numbersAfter,
              ...(fixed.itemsAfter ? { itemsAfter: fixed.itemsAfter } : {}),
            };
          }
          for (const note of reconciled.notes) {
            issues.push({ level: "warn", chapterIdx: start, message: `${note}（按卷纲收支计划自动对齐）` });
          }
        }
        const missingState = items.filter((c) => !c.stateAfter).map((c) => `第${c.chapterIdx}章缺少 stateAfter（章节结束状态）`);
        const contractInputs: ChapterContractInput[] = items.map((c) => ({
          ...(c.stateAfter ?? { numbersAfter: [] }),
          chapterIdx: c.chapterIdx,
          goal: c.goal,
          scenes: c.scenes,
          conflict: c.conflict,
          infoGain: c.infoGain,
          mustHit: c.mustHit,
          hookText: c.hookText,
        }));
        const contractErrors = validateChapterContracts(contractInputs, {
          book: bookContract,
          volume: volumeContract,
          volumeRange: { fromChapter: start, toChapter: end },
          prev: prevContract,
        });
        for (const msg of missingState) {
          issues.push({ level: "error", chapterIdx: start, message: msg });
        }
        // 卷区间只是规划值，模型常在同一卷内浮动；越界按警告处理，避免整批章纲被卡死。
        // 真正的数值矛盾由写后契约对账（checkStateDrift）与规则层兜底。
        for (const msg of contractErrors) {
          // 数值上下限/卷区间都是规划值，模型常在同一卷内浮动；按警告处理，避免整批章纲被卡死。
          const soft =
            msg.includes("超出本卷区间") ||
            msg.includes("低于下限") ||
            msg.includes("超出上限") ||
            msg.includes("高于上限") ||
            msg.includes("不在全书契约里") ||
            // 倒计时／阶位这类是叙事层提醒：模型一句「重新计时」就能圆过去，
            // 但硬卡会把整批章纲打回三次、一章都落不了库。
            msg.includes("倒计时") ||
            msg.includes("阶位");
          issues.push({ level: soft ? "warn" : "error", chapterIdx: start, message: msg });
        }
        // 章纲 ↔ 伏笔计划 / 卷节拍 对齐：缺失的 plant/payoff 按 error 打回重排，
        // 节拍对不上按 warn 记录（这是叙述层提醒，不该卡死整批）。
        const alignIssues = chapterAlignmentIssues(
          items.map((c) => ({
            chapterIdx: c.chapterIdx,
            goal: c.goal,
            conflict: c.conflict,
            scenes: c.scenes,
            foreshadowOps: c.foreshadowOps,
          })),
          { foreshadows, beats: beatRanges },
        ).filter((i) => i.chapterIdx >= start && i.chapterIdx <= end);
        const alignErrors = new Set<number>();
        for (const a of alignIssues) {
          issues.push({ level: a.level, chapterIdx: a.chapterIdx, message: a.message });
          if (a.level === "error") alignErrorMsgs.add(a.message);
        }

        const missing = wanted.filter((n) => !items.some((c) => c.chapterIdx === n));
        if (missing.length > 0) {
          // 模型偶尔一次排不满 10 章：不要在最后一轮把它当硬错误整批丢掉，
          // 写进去的这几章先落库，下一轮再补缺的那几章（页码会显示仍缺哪几章）。
          issues.push({
            level: attempt === 2 ? "warn" : "error",
            chapterIdx: missing[0]!,
            message:
              attempt === 2
                ? `模型这次只排到 ${items.length}/${wanted.length} 章，漏了第 ${missing.join("、")} 章（已按现有章数落库，可再点一次补齐）`
                : `漏写了第 ${missing.join("、")} 章`,
          });
        }
        const errors = issues.filter((i) => i.level === "error");
        if (errors.length === 0) {
          lastReason = "";
          break;
        }
        lastReason = errors.slice(0, 6).map((e) => `第${e.chapterIdx}章 ${e.message}`).join("；");
      } catch (e) {
        lastReason = (e as Error).message;
      }

      if (attempt === 2) {
        // 最后一轮：把还剩下的 error 全部降级成 warn 后落库。
        // 理由：重排三次仍不过，说明是模型的能力边界；整批丢掉会让用户「一章都写不了」，
        // 而写进去的章纲至少有 80% 是对的，作者还能手改、也能之后重排这几章。
        // 所有降级项都留在 issues 里（页面上能看到），不会悄悄吞掉。
        for (let k = 0; k < issues.length; k++) {
          if (issues[k].level !== "error") continue;
          const suffix = alignErrorMsgs.has(issues[k].message)
            ? "（自动重排 3 次仍未补上，已记为警告）"
            : "（自动重排 3 次仍未修好，已按现有结果落库，可稍后重排这几章）";
          issues[k] = { ...issues[k], level: "warn", message: `${issues[k].message}${suffix}` };
        }
        lastReason = "";
        break;
      }
    }

    allIssues.push(...issues);

    const t = now();
    tx(db, () => {
      const ins = db.prepare(
        `INSERT INTO outline_chapter
          (id, project_id, chapter_idx, volume_idx, source, status, goal, title, scenes_json, cast_json,
           conflict, info_gain, hook_type, hook_text, foreshadow_ops_json, must_hit_json, continuity_anchor,
           word_budget, chapter_id, from_beat_id, edited_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'planned', 'planned', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'ai', ?, ?)
         ON CONFLICT(project_id, chapter_idx) DO UPDATE SET
           volume_idx = excluded.volume_idx, goal = excluded.goal, title = excluded.title, scenes_json = excluded.scenes_json,
           cast_json = excluded.cast_json, conflict = excluded.conflict, info_gain = excluded.info_gain,
           hook_type = excluded.hook_type, hook_text = excluded.hook_text,
           foreshadow_ops_json = excluded.foreshadow_ops_json, must_hit_json = excluded.must_hit_json,
           continuity_anchor = excluded.continuity_anchor,
           word_budget = excluded.word_budget, source = 'planned', updated_at = excluded.updated_at
         WHERE NOT (
           outline_chapter.source = 'opening'
           AND EXISTS (
             SELECT 1 FROM chapter c
             WHERE c.project_id = outline_chapter.project_id
               AND c.chapter_idx = outline_chapter.chapter_idx
               AND c.word_count > 0
           )
         )`,
      );
      for (const c of items) {
        const mustHit = c.hasPayoff && c.payoffType ? [...c.mustHit, `爽点：${c.payoffType}`].slice(0, 5) : c.mustHit;
        ins.run(
          ulid(),
          projectId,
          c.chapterIdx,
          volumeOf(c.chapterIdx, vols),
          c.goal,
          cleanChapterTitle(c.title || c.goal, 16) || null,
          JSON.stringify(c.scenes),
          JSON.stringify(c.cast),
          c.conflict,
          c.infoGain,
          c.hookType,
          c.hookText,
          JSON.stringify(c.foreshadowOps ?? []),
          JSON.stringify(mustHit),
          c.continuityAnchor ?? null,
          chapterBudget,
          t,
          t,
        );
        generated++;
      }
    });

    // 章纲里 plant 了但计划表没有的 key 先补登记，否则下一轮对齐会把「模型自己起的 key」当成缺漏
    registerOutlineForeshadows(projectId, db);

    // 章纲落库后按 foreshadow_ops 回放伏笔状态（plant/advance/payoff），
    // 不再靠「到期即 planted」猜；payoff 也会写回收章，全书检测才不会假报「到期未回收」。
    syncForeshadowStatus(projectId, { db });

    // 保存本章的设定契约；后面章节的旧契约标记为 stale，等待重新生成时对账。
    for (const c of items) {
      if (c.stateAfter) persistContract(projectId, "chapter", c.chapterIdx, c.stateAfter, [], db);
    }
    // 契约状态按当前大纲重新判定：章纲落库时默认是 ok，
    // 但数值越界/收支不明这类问题必须如实标出来，不能让界面显示「已约束」而实际有错。
    refreshContracts(projectId, db);
    // 任务状态从章纲回放到事实登记表，正文注入与结算对账都读这一份
    syncStoryFacts(projectId, db);
    markContractStale(projectId, "chapter", end + 1, db);

    onProgress?.({
      message: `已完成第 ${start}–${end} 章`,
      done: Math.min(totalChapters, generated),
      total: totalChapters,
    });
  }

  recordWatchHashes(projectId, "chapter.outline", db);
  return { generated, issues: allIssues };
}
