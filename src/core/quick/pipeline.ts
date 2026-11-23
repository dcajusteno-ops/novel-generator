import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { createProject, getProject, type ProjectRow } from "../db/repos/project.ts";
import { confirmBrief, ensureBrief, patchBrief } from "../db/repos/brief.ts";
import { generateOverview, patchBlock, getOverview } from "../overview/generate.ts";
import { commitOverview } from "../overview/commit.ts";
import { MAX_CHAPTERS, generateBookOutline } from "../outline/generate.ts";
import { runAutopilot } from "../chapters/autopilot.ts";
import { generateChapterOutlines } from "../outline/chapters.ts";
import type { JobProgress } from "../jobs/runner.ts";

/**
 * 「傻瓜式」一键开书：
 * 只问四件事（频道、题材、一句话点子、先写几章），剩下全部自动串起来。
 *
 * 建项目与立项是同步的（不调模型，几百毫秒）；
 * 总览 → 提交 → 全书大纲 → 章纲 → 正文 放在一个后台任务里跑，
 * 页面靠 /api/projects/:id/tasks 看进度，切走再回来能接上。
 */

export interface QuickBookOptions {
  channel: "男频" | "女频";
  genre: string;
  /** 一句话点子：写进立项的自由描述，模型据此想书名与设定 */
  idea?: string;
  /** 先写几章正文（1–10） */
  chapters: number;
  /** 全书规划多少章（决定大纲规模），默认 8 */
  targetChapters?: number;
  /** 每章字数，默认 2200 */
  chapterWords?: number;
}

export interface QuickContext {
  setProgress: (p: JobProgress) => void;
  setLiveText: (text: string) => void;
  signal: AbortSignal;
}

export interface QuickBookResult {
  projectId: string;
  title: string;
  chapters: number;
  words: number;
  /** 实际走到的阶段，便于页面给出下一步提示 */
  stoppedAt: "autopilot" | "brief";
}

const DEFAULT_TARGET_CHAPTERS = 8;
const DEFAULT_CHAPTER_WORDS = 2200;

export function normalizeQuickOptions(input: Partial<QuickBookOptions>): QuickBookOptions {
  const channel = input.channel === "女频" ? "女频" : "男频";
  const genre = String(input.genre ?? "").trim();
  if (!genre) throw new Error("先选一个题材");
  const target = Math.max(4, Math.min(MAX_CHAPTERS, Math.floor(Number(input.targetChapters ?? DEFAULT_TARGET_CHAPTERS))));
  const chapters = Math.max(1, Math.min(Math.min(10, target), Math.floor(Number(input.chapters ?? 3))));
  const chapterWords = Math.max(1200, Math.min(4000, Math.floor(Number(input.chapterWords ?? DEFAULT_CHAPTER_WORDS))));
  const idea = String(input.idea ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  return { channel, genre, idea, chapters, targetChapters: target, chapterWords };
}

/** 立项字段的默认值：用户只要选频道和题材，其余先给一套能直接跑的组合 */
function briefPatch(opts: QuickBookOptions): Record<string, unknown> {
  const idea = opts.idea || `${opts.genre}题材，主角从最低处起手，一步步把欠他的东西要回来`;
  return {
    channel: opts.channel,
    genre: opts.genre,
    subGenre: "",
    // tone 有 CHECK 约束：terse / lush / suspense / hot，女频走细腻、男频走爽快
    tone: opts.channel === "女频" ? "lush" : "hot",
    scale: "serial",
    targetChapters: opts.targetChapters ?? DEFAULT_TARGET_CHAPTERS,
    chapterWords: opts.chapterWords ?? DEFAULT_CHAPTER_WORDS,
    commercialIntensity: "strong",
    protagonistSeed: {
      archetype: opts.channel === "女频" ? "隐忍反击型" : "逆境反击型",
      flaw: "把事都自己扛",
      bottomLine: "不伤无辜",
      pov: "第三人称限知",
      want: opts.channel === "女频" ? "拿回被夺走的人生" : "把失去的连本带利要回来",
    },
    gfPreference: { type: "系统", style: "有代价、会记账" },
    hookPreference: opts.channel === "女频" ? ["情绪拉扯", "打脸", "期待感"] : ["打脸", "升级", "期待感"],
    mustHave: [],
    avoid: [],
    freeText: idea,
  };
}

/**
 * 同步建项目 + 填立项 + 确认立项（不调模型）。
 * 返回的项目已经可以进总览生成。
 */
export function createQuickProject(input: QuickBookOptions, db: Db = ensureMigrated()): ProjectRow {
  const opts = normalizeQuickOptions(input);
  const project = createProject(
    {
      title: `${opts.genre}·新书`,
      channel: opts.channel,
      genre: opts.genre,
      targetChapters: opts.targetChapters ?? DEFAULT_TARGET_CHAPTERS,
      chapterWords: opts.chapterWords ?? DEFAULT_CHAPTER_WORDS,
    },
    db,
  );
  ensureBrief(project.id, db);
  patchBrief(project.id, briefPatch(opts), db);
  confirmBrief(project.id, db);
  return getProject(project.id, db) ?? project;
}

/**
 * 后台主流程：总览 → 自动确认 13 块 → 提交 → 全书大纲 → 无人值守写正文。
 * 任何一步抛错都会让任务标 failed，页面能看到原因。
 */
export async function runQuickBook(
  projectId: string,
  opts: QuickBookOptions,
  ctx: QuickContext,
  db: Db = ensureMigrated(),
): Promise<QuickBookResult> {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");
  const total = 6;
  const step = (i: number, message: string) =>
    ctx.setProgress({ message: `第 ${i}/${total} 步 · ${message}`, current: i, total });
  const checkCancel = () => {
    if (ctx.signal.aborted) throw new Error("已取消");
  };

  // 1. 总览（13 块，最慢的一步）
  step(1, "生成 13 块总览（书名、简介、世界观、人物、金手指…）");
  checkCancel();
  await generateOverview(projectId, {}, db);
  checkCancel();

  // 2. 自动确认每一块：校验不过的才跳过，不让它卡住整条流水线
  step(2, "自动确认总览各块");
  const state = getOverview(projectId, db);
  let confirmed = 0;
  for (const block of state.blocks) {
    if (block.status === "confirmed" && block.validation.ok) {
      confirmed++;
      continue;
    }
    if (!block.validation.ok) continue;
    try {
      patchBlock(projectId, block.key, block.content, "confirmed", db);
      confirmed++;
    } catch {
      // 单块确认失败不阻塞：commitOverview 会明确列出还差哪几块
    }
  }
  if (confirmed === 0) throw new Error("总览没有生成出可确认的块，请稍后重试");

  // 3. 物化设定
  step(3, "提交设定（人物、势力、金手指、故事弧…）");
  const commit = commitOverview(projectId, db);
  checkCancel();

  // 4. 全书大纲（含卷纲骨架）
  step(4, "生成全书大纲与分卷");
  await generateBookOutline(projectId, db);
  checkCancel();

  // 5. 章纲：第 1–3 章必须先有章纲，自动巡航才肯动笔
  const outlineTo = Math.max(Math.min(3, opts.chapters), 1);
  step(5, `拆第 1–${outlineTo} 章的章纲`);
  checkCancel();
  await generateChapterOutlines(
    projectId,
    { from: 1, to: outlineTo },
    db,
    (p) => ctx.setProgress({ message: `第 5/${total} 步 · ${p.message}`, current: 5, total }),
    ctx.signal,
  );
  checkCancel();

  // 6. 写正文：runAutopilot 内部会按需补卷纲与后续章纲
  step(6, `开始写正文（目标第 ${opts.chapters} 章）`);
  const result = await runAutopilot(
    projectId,
    { until: opts.chapters, targetWords: 0, chunkSize: Math.min(3, opts.chapters) },
    {
      // current 固定成 5，页面靠它判断走到第几步；章节进度放在 done/total 里
      setProgress: (p) => ctx.setProgress({ ...p, current: 6, total, message: `第 6/${total} 步 · ${p.message}` }),
      setLiveText: ctx.setLiveText,
      signal: ctx.signal,
    },
    db,
  );

  const words = (
    db
      .prepare(`SELECT COALESCE(SUM(word_count), 0) AS words FROM chapter WHERE project_id = ?`)
      .get(projectId) as unknown as { words: number }
  ).words;

  return {
    projectId,
    title: commit.title || project.title,
    chapters: result.written.length,
    words,
    stoppedAt: "autopilot",
  };
}
