import type { Db } from "../db/driver.ts";
import { getProject } from "../db/repos/project.ts";
import { writeAndRepair, type RepairResult } from "./repair.ts";
import { LlmError } from "../llm/errors.ts";
import { summarizeChapter } from "./summary.ts";
import { extractChapterState } from "../state/state.ts";
import { settleChapter } from "./settle.ts";
import { digestChapter } from "./digest.ts";
import { autoReworkEnabled, decideRework, reworkChapter } from "./rework.ts";
import { generateChapterOutlines } from "../outline/chapters.ts";
import { volumeContractBlockers } from "../outline/contract.ts";
import { findNextChapter, ensureVolumeOutlines } from "./pipeline.ts";
import { finaleIdxs, finaleState, markProjectDone, planFinale, writeFinaleOutlines } from "./finale.ts";
import { normalizeWordsMode, saveWritingGoal, type WordsMode } from "../goals/store.ts";
import { maybeAutoExtract } from "../knowledge/auto.ts";
import type { JobProgress } from "../jobs/runner.ts";

export interface AutopilotOptions {
  /** 写作目标：写到第几章停止 */
  until?: number;
  /** 全书目标字数，0 或未传表示不设字数目标 */
  targetWords?: number;
  /** 字数目标怎么生效：soft（默认，写满章节优先）/ cap（到数即停） */
  wordsMode?: WordsMode;
  /** 每批多少章（默认 10），写完一批会自动继续下一批 */
  chunkSize?: number;
  /**
   * 目标章数写完后是否自动判定收官并补大结局章（默认 true）。
   * 判定为「主线已收束」时不会多写；判定失败时按旧行为停在目标章数。
   */
  autoFinale?: boolean;
}

export interface AutopilotContext {
  setProgress: (p: JobProgress) => void;
  setLiveText: (text: string) => void;
  signal: AbortSignal;
}

export interface AutopilotResult {
  written: number[];
  outlines: number;
  words: number;
  reason: "target" | "words" | "cancelled" | "empty" | "blocked";
  /** 收官的补充信息（没走到收官判定时为 undefined） */
  finale?: {
    /** 本次判定结果为「需要补大结局」 */
    planned: number;
    /** 大结局章已经全部写完 */
    done: boolean;
    /** 判定理由 */
    note: string;
  };
}

/**
 * 到达全书字数目标后该做什么（抽成纯函数，方便单测）：
 * - `stop`：cap 模式，到数即停；
 * - `notify`：soft 模式，只提示一次，继续写满目标章节；
 * - `none`：还没到字数目标，或已经提示过了。
 */
export type WordGoalAction = "stop" | "notify" | "none";

export function wordGoalAction(
  wordsMode: WordsMode,
  targetWords: number,
  words: number,
  notified: boolean,
): WordGoalAction {
  if (targetWords <= 0 || words < targetWords) return "none";
  if (wordsMode === "cap") return "stop";
  return notified ? "none" : "notify";
}

/** 模型/网络类瞬时错误：同一章原样重试即可，不该让整次巡航停下 */
function isTransientWriteError(err: unknown): boolean {
  if (err instanceof LlmError) return err.retryable;
  const msg = String((err as Error)?.message ?? "");
  // 模型偶尔返回空正文，重试一次通常就能写出来
  return msg.includes("模型没有返回正文");
}

/** 可被 abort 打断的等待：用户点停止时立刻返回，不拖到重试结束 */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 目标式无人值守写作：
 * 以「写到第 N 章」和「全书目标字数」为约束，内部按 10 章一批推进，
 * 写完一批自动继续，直到目标达成、没有可写内容，或用户主动停止。
 * 字数目标默认只作预算提醒（写满章节优先），`wordsMode: "cap"` 时才会到数即停。
 */
export async function runAutopilot(
  projectId: string,
  opts: AutopilotOptions,
  ctx: AutopilotContext,
  db: Db,
): Promise<AutopilotResult> {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");

  const target = Math.max(1, Math.min(project.target_chapters, Math.floor(Number(opts.until ?? project.target_chapters))));
  const chunkSize = Math.max(1, Math.min(20, Math.floor(Number(opts.chunkSize ?? 10))));
  const targetWords = Math.max(0, Math.floor(Number(opts.targetWords ?? 0)));
  const wordsMode = normalizeWordsMode(opts.wordsMode);
  saveWritingGoal(projectId, { untilChapter: target, targetWords, wordsMode }, db);

  /**
   * 全书目标章数：只有写到「书本身的目标章数」才谈得上收官。
   * 用户把 until 设成 300 想先写一半时，不能在第 300 章就判大结局。
   */
  const bookTarget = Math.max(1, Math.floor(Number(project.target_chapters)));
  const atBookEnd = target >= bookTarget;
  const autoFinale = opts.autoFinale !== false;

  /** 本次巡航实际写到的上限：目标章数，或已落库的大结局末章 */
  let stopAt = target;
  let finaleChecked = false;
  let finaleNote = "";
  {
    const existing = finaleIdxs(projectId, db);
    if (existing.length > 0) {
      stopAt = Math.max(stopAt, existing[existing.length - 1]);
      // 已经有了大结局章（上次巡航写过/写过一半）：直接接着写，不再重复判定
      finaleChecked = true;
      finaleNote = `沿用已有的 ${existing.length} 章大结局（第 ${existing[0]}–${existing[existing.length - 1]} 章）`;
    }
  }

  const totalWords = (): number => {
    const row = db
      .prepare(`SELECT COALESCE(SUM(word_count), 0) AS words FROM chapter WHERE project_id = ?`)
      .get(projectId) as unknown as { words: number };
    return row.words;
  };

  const written: number[] = [];
  let outlines = 0;
  let chunkDone = 0;
  let summaryFailed = 0;
  let stateFailed = 0;
  let settleFailed = 0;
  let consecutiveFail = 0;

  const runStart = Date.now();
  /** 当前刚刚写完/正在写的章号，用来估算剩余时间 */
  let pacingIdx = 0;
  /** 同一章连续写不出正文（<=300 字）的次数，防止卡在同一章无限循环 */
  const thinAttempts = new Map<number, number>();
  /** 已经自动重写过的章，每章只重写一次，避免死循环 */
  const reworked = new Set<number>();
  let reworkCount = 0;
  /** 结算没对平 / 门禁硬项挂了时，是否按右侧未达成项重写一遍 */
  const autoRework = autoReworkEnabled(projectId, db);
  /** 上一章用时（毫秒），只用于进度文案 */
  let paceLast = 0;
  /** soft 模式下字数目标只提示一次，避免每章都刷同一条消息 */
  let wordsGoalNotified = false;

  /** 按「已写章数 / 已耗时」估剩余时间；样本太小时返回 0，页面不显示 */
  const estimateEta = (): number => {
    if (written.length === 0) return 0;
    const remains = Math.max(0, target - pacingIdx);
    if (remains === 0) return 0;
    const perChapter = (Date.now() - runStart) / written.length;
    return Math.round(perChapter * remains);
  };

  const base = () => ({
    done: chunkDone,
    total: chunkSize,
    overallDone: written.length,
    target,
    wordTarget: targetWords,
    elapsedMs: Date.now() - runStart,
    etaMs: estimateEta(),
  });

  /**
   * 到全书目标章数后判一次收官。
   * 返回 true = 已经落了大结局章纲，可以接着写；false = 不用再写（已收束/判定失败/关闭了收官）。
   */
  const tryPlanFinale = async (): Promise<boolean> => {
    if (!autoFinale || finaleChecked) return false;
    finaleChecked = true;
    ctx.setProgress({
      phase: "收官",
      message: `已写到目标第 ${target} 章，正在判断主线是否收束…`,
      ...base(),
    });
    try {
      const planned = await planFinale(projectId, db, { signal: ctx.signal });
      if (planned.needed) {
        const idxs = writeFinaleOutlines(projectId, planned, db);
        if (idxs.length > 0) {
          stopAt = Math.max(stopAt, idxs[idxs.length - 1]);
          finaleNote = planned.reason;
          ctx.setProgress({
            phase: "收官",
            message:
              `第 ${target} 章写完了，但主线还没真正收束（${planned.reason}）；` +
              `自动补 ${idxs.length} 章大结局（第 ${idxs[0]}–${idxs[idxs.length - 1]} 章），接着写…`,
            ...base(),
          });
          return true;
        }
      }
      finaleNote = planned.reason || "主线已经收束";
      ctx.setProgress({
        phase: "收官",
        message: `第 ${target} 章已是全书结尾，主线已经收束（${finaleNote}）；没有再加章节。`,
        ...base(),
      });
      return false;
    } catch (e) {
      finaleNote = `收官判定失败：${(e as Error).message}`;
      if (!ctx.signal.aborted) {
        ctx.setProgress({
          phase: "收官",
          message:
            `已写到目标第 ${target} 章，但收官判定没有跑通：${(e as Error).message}。` +
            "正文不受影响；可以在章纲页手动补大结局章，或重新开始巡航再判一次。",
          ...base(),
        });
      }
      return false;
    }
  };

  /** 收尾：大结局写完就把项目标成 done，并带上收官信息 */
  const finaleResult = (reason: AutopilotResult["reason"]): AutopilotResult => {
    const fs = finaleState(projectId, db);
    if (fs.idxs.length > 0 && fs.written) markProjectDone(projectId, db);
    return {
      written,
      outlines,
      words: totalWords(),
      reason,
      finale:
        fs.idxs.length > 0
          ? {
              planned: fs.idxs.length,
              done: fs.written,
              note: finaleNote || (fs.written ? "大结局已写完" : "大结局还没写完"),
            }
          : finaleNote
            ? { planned: 0, done: atBookEnd, note: finaleNote }
            : undefined,
    };
  };

  for (;;) {
    if (ctx.signal.aborted) return { written, outlines, words: totalWords(), reason: "cancelled" };

    const words = totalWords();
    ctx.setProgress({ words, ...base() });
    // 字数目标：cap 模式到数即停；soft 模式只提示，继续写满目标章节（超出部分用户已知情）
    const wordAction = wordGoalAction(wordsMode, targetWords, words, wordsGoalNotified);
    if (wordAction === "stop") return { written, outlines, words, reason: "words" };
    if (wordAction === "notify") {
      wordsGoalNotified = true;
      ctx.setProgress({
        phase: "巡航",
        message:
          `全书已到 ${targetWords.toLocaleString("zh-CN")} 字目标，按「写满章节」继续写到第 ${target} 章` +
          `（余下章节照常写，不再受字数目标限制；想停在字数目标请切到「到数即停」）`,
        words,
        ...base(),
      });
    }

    const next = findNextChapter(db, projectId, stopAt);
    if (!next || next.idx > stopAt) {
      // 目标章数早就写完了（例如上次巡航写完目标章数就停了）：
      // 这里也要判一次收官，不能把「没章节可写」直接当成结束。
      const planned = await tryPlanFinale();
      if (ctx.signal.aborted) return { written, outlines, words: totalWords(), reason: "cancelled" };
      if (planned) continue;
      return finaleResult(atBookEnd && finaleChecked ? "target" : "empty");
    }

    if (next.needsOutline && next.idx < 4) {
      throw new Error("第 1–3 章还没有章纲，先去「开篇方案」确认黄金三章");
    }

    if (next.needsOutline) {
      if (next.idx > target) {
        // 大结局章纲被删掉了：不能拿「中段章节」的章纲生成去顶，否则会把结局写成没完没了
        ctx.setProgress({
          phase: "已暂停",
          message: `第 ${next.idx} 章是大结局章，但章纲已不存在，自动巡航已暂停；请重新开始巡航让系统重新规划大结局。`,
          current: next.idx,
          ...base(),
        });
        return { written, outlines, words: totalWords(), reason: "blocked" };
      }
      const to = Math.min(target, next.idx + 9);
      const blockers = volumeContractBlockers(projectId, next.idx, to, db);
      if (blockers.length) {
        const n = blockers.reduce((acc, b) => acc + b.errors.length, 0);
        const first = blockers[0];
        ctx.setProgress({
          message: `第 ${first.fromChapter}–${first.toChapter} 章所在卷的设定契约有 ${n} 处收支/阶位问题，自动巡航已暂停；请先在大纲页重新生成该卷卷纲，或手动生成章纲并确认继续。`,
          ...base(),
        });
        return { written, outlines, words: totalWords(), reason: "blocked" };
      }
      await ensureVolumeOutlines(
        db,
        projectId,
        next.idx,
        to,
        (p) => ctx.setProgress({ ...p, ...base() }),
        chunkSize,
        chunkDone,
        ctx.signal,
      );
      ctx.setProgress({ message: `自动生成第 ${next.idx}–${to} 章章纲…`, ...base() });
      const r = await generateChapterOutlines(
        projectId,
        { from: next.idx, to },
        db,
        (p) => ctx.setProgress({ message: p.message, ...base() }),
        ctx.signal,
      );
      outlines += r.generated;
      continue;
    }

    if (next.idx > 1) {
      const prev = db
        .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
        .get(projectId, next.idx - 1) as unknown as { content: string } | undefined;
      if (!prev || prev.content.length <= 300) {
        throw new Error(`第 ${next.idx - 1} 章还没有正文，不能跳写第 ${next.idx} 章`);
      }
    }

    pacingIdx = next.idx;
    ctx.setProgress({
      phase: "写正文",
      message: `正在写第 ${next.idx} 章（目标第 ${target} 章，本次累计 ${written.length} 章）…`,
      current: next.idx,
      chars: 0,
      ...base(),
    });
    ctx.setLiveText("");
    const chapterStart = Date.now();
    const MAX_WRITE_ATTEMPTS = 3;
    let wrote: RepairResult | null = null;
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      try {
        // 与手动「重新生成」同一条链路：写完先体检，没过就定点返修/整章重写（最多 3 轮），
        // 只差章末断章时还会单独重写结尾，最后留质量最好的一版。
        // 以前巡航只写一次，章末平收这类问题会一路带着走，最后 blocked。
        wrote = await writeAndRepair(
          projectId,
          next.idx,
          {
            signal: ctx.signal,
            maxAttempts: 3,
            onDelta: (_delta, full) => {
              ctx.setLiveText(full);
              ctx.setProgress({ phase: "写正文", current: next.idx, chars: full.length });
            },
            onProgress: (message) => ctx.setProgress({ phase: "写正文", message, current: next.idx }),
          },
          db,
        );
        break;
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        // 模型偶发超时/断网/空返回：同一章重试，避免一次抖动就让整次巡航「自动停止」
        if (attempt >= MAX_WRITE_ATTEMPTS || !isTransientWriteError(err)) throw err;
        const waitMs = attempt === 1 ? 15_000 : 45_000;
        ctx.setProgress({
          phase: "等待重试",
          message:
            `第 ${next.idx} 章生成中断：${(err as Error).message}；` +
            `${Math.round(waitMs / 1000)} 秒后自动重试（第 ${attempt + 1}/${MAX_WRITE_ATTEMPTS} 次）…`,
          current: next.idx,
          ...base(),
        });
        await sleepAbortable(waitMs, ctx.signal);
        if (ctx.signal.aborted) return { written, outlines, words: totalWords(), reason: "cancelled" };
      }
    }
    if (!wrote) throw new Error(`第 ${next.idx} 章生成失败`);
    const r = wrote;
    // 同一章连续写不出正文（<=300 字）会一直被 findNextChapter 重新选中，必须打断
    if (r.wordCount <= 300) {
      const tries = (thinAttempts.get(next.idx) ?? 0) + 1;
      thinAttempts.set(next.idx, tries);
      if (tries >= 2) {
        throw new Error(
          `第 ${next.idx} 章连续 ${tries} 次都只写进 ${r.wordCount} 字（不足 300），自动巡航已停止。` +
            "请打开该章手动重写，或换一个模型后再继续巡航。",
        );
      }
    } else {
      thinAttempts.delete(next.idx);
    }
    ctx.setProgress({ phase: "摘要", message: `第 ${next.idx} 章正文完成：${r.wordCount} 字，正在生成摘要…`, current: next.idx, chars: r.wordCount, ...base() });
    // 摘要 + 状态卡：优先合并成一次调用；失败再回退到两次
    let digested = false;
    try {
      digested = (await digestChapter(projectId, next.idx, db, { signal: ctx.signal })) !== null;
    } catch {
      digested = false;
    }
    let stateOk = digested;
    if (!digested) {
      await summarizeChapter(projectId, next.idx, db)
        .then((ok) => {
          if (!ok) summaryFailed += 1;
        })
        .catch(() => {
          summaryFailed += 1;
        });
      // 状态卡：写下一章前的硬事实基线，失败只计数不阻断
      try {
        stateOk = (await extractChapterState(projectId, next.idx, db, { signal: ctx.signal })) !== null;
      } catch {
        stateOk = false;
      }
    }
    if (!stateOk) stateFailed += 1;
    ctx.setProgress({
      phase: "状态卡",
      message: `第 ${next.idx} 章：摘要/状态卡完成，正在章末结算（对平契约与数值）…`,
      current: next.idx,
      ...base(),
    });
    // 章末结算：对契约/规则做一次定点对平，补不平会回滚并保留 needs_review。
    // 结算本身偶发模型失败时只记账不炸整次巡航——正文已经落库，后面可以补结算。
    let settleStatus: string | null = null;
    if (stateOk) {
      try {
        const settled = await settleChapter(
          projectId,
          next.idx,
          {
            signal: ctx.signal,
            stateFresh: stateOk,
            onProgress: (message) => ctx.setProgress({ phase: "结算", message, current: next.idx }),
          },
          db,
        );
        settleStatus = settled.status;
      } catch (e) {
        if (ctx.signal.aborted) return { written, outlines, words: totalWords(), reason: "cancelled" };
        settleFailed += 1;
        ctx.setProgress({
          phase: "结算",
          message: `第 ${next.idx} 章章末结算中断：${(e as Error).message}（正文已保留，可在章节页补结算）`,
          current: next.idx,
          ...base(),
        });
      }
    }

    // 门禁层面的返修已经由 writeAndRepair 做完（定点修/整章重写各一轮，留最好一版）；
    // 这里只处理「章末结算没能对平」——结算改了正文、契约/数值仍偏，才值得整章再写一遍。
    let finalVerdict = r.verdict;
    let finalGates = r.gates;
    if (autoRework && !reworked.has(next.idx) && settleStatus === "unresolved") {
      const decision = decideRework({ settleStatus, verdict: r.verdict, gates: r.gates });
      if (decision.needed) {
        reworked.add(next.idx);
        ctx.setProgress({
          phase: "重写",
          message: `第 ${next.idx} 章：${decision.reasons.join("；")}，正在按右侧未达成项重写一遍…`,
          current: next.idx,
          ...base(),
        });
        try {
          const rw = await reworkChapter(
            projectId,
            next.idx,
            {
              signal: ctx.signal,
              onProgress: (message) => ctx.setProgress({ phase: "重写", message, current: next.idx }),
              onDelta: (_delta, full) => {
                ctx.setLiveText(full);
                ctx.setProgress({ phase: "重写", current: next.idx, chars: full.length });
              },
            },
            db,
          );
          finalVerdict = rw.wrote.verdict;
          finalGates = rw.wrote.gates;
          settleStatus = rw.settleStatus;
          reworkCount += 1;
        } catch (e) {
          if (!ctx.signal.aborted) {
            ctx.setProgress({
              phase: "重写",
              message: `第 ${next.idx} 章自动重写失败：${(e as Error).message}（保留上一版正文，可在章节页手动重生成）`,
              current: next.idx,
            });
          }
        }
      }
    }
    if (settleStatus === "unresolved") {
      settleFailed += 1;
      ctx.setProgress({
        message: `第 ${next.idx} 章结算未通过：偏差未消（详见该章右栏）`,
        current: next.idx,
      });
    }
    const hardFail = finalVerdict === "fail" && finalGates.some((g) => g.status === "fail" && g.key !== "wordCeiling");
    consecutiveFail = hardFail ? consecutiveFail + 1 : 0;
    if (consecutiveFail >= 2) {
      // 以前这里静默 return blocked，页面只能显示「自动巡航完成」，用户完全不知道发生了什么
      const failedGates = finalGates
        .filter((g) => g.status === "fail" && g.key !== "wordCeiling")
        .map((g) => g.name)
        .join("、");
      ctx.setProgress({
        phase: "已暂停",
        message:
          `第 ${next.idx} 章与上一章的硬性门禁都没通过（${failedGates || "质量门禁"}），自动巡航已暂停：` +
          "继续硬写只会把问题越叠越多。请先打开这两章处理，再重新开始巡航。",
        current: next.idx,
        ...base(),
      });
      return { written, outlines, words: totalWords(), reason: "blocked" };
    }
    written.push(next.idx);
    chunkDone += 1;

    paceLast = Date.now() - chapterStart;
    ctx.setProgress({
      phase: "完成",
      message: `第 ${next.idx} 章完成：${r.wordCount} 字 · 用时 ${(paceLast / 60000).toFixed(1)} 分钟` +
        `（全书约 ${totalWords()} 字${targetWords > 0 ? ` / 目标 ${targetWords} 字` : ""}）` +
        `${r.attempts.length > 1 ? ` · 体检返修 ${r.attempts.length - 1} 次` : ""}` +
        `${r.endingRepaired ? " · 章末重写" : ""}` +
        `${summaryFailed ? ` · 摘要失败 ${summaryFailed} 章` : ""}${stateFailed ? ` · 状态卡失败 ${stateFailed} 章` : ""}${reworkCount ? ` · 自动重写 ${reworkCount} 章` : ""}${settleFailed ? ` · 结算未通过 ${settleFailed} 章` : ""}`,
      current: next.idx,
      chars: r.wordCount,
      ...base(),
    });

    if (next.idx >= target) {
      // 用户只要求写到目标之前（until < 书的目标章数）：到这里就停，不谈收官
      if (!atBookEnd) return { written, outlines, words: totalWords(), reason: "target" };

      // 第一次走到全书目标章数：问一次模型主线收束没有，没收束就补 1–3 章大结局
      if (!finaleChecked) {
        const planned = await tryPlanFinale();
        if (ctx.signal.aborted) return { written, outlines, words: totalWords(), reason: "cancelled" };
        if (planned) continue;
      }

      // 已落库的大结局章还没写完：继续往后写（下一轮 findNextChapter 会取到它）
      const fs = finaleState(projectId, db);
      if (fs.idxs.length > 0 && !fs.written) continue;

      return finaleResult("target");
    }

    if (chunkDone >= chunkSize) {
      chunkDone = 0;
      ctx.setProgress({
        message: `本批 ${chunkSize} 章完成，自动继续下一批…`,
        done: 0,
        total: chunkSize,
        overallDone: written.length,
        words: totalWords(),
      });
    }
  }

  // 巡航收尾补一次：写章时如果因为正在跑抽取而没排上，这里把攒下的章节交给后台抽取
  try {
    maybeAutoExtract(projectId, db);
  } catch {
    /* 自动抽取失败不影响巡航结果 */
  }
}
