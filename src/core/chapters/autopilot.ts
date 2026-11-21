import type { Db } from "../db/driver.ts";
import { getProject } from "../db/repos/project.ts";
import { writeChapter } from "./write.ts";
import { summarizeChapter } from "./summary.ts";
import { extractChapterState } from "../state/state.ts";
import { settleChapter } from "./settle.ts";
import { digestChapter } from "./digest.ts";
import { generateChapterOutlines } from "../outline/chapters.ts";
import { volumeContractBlockers } from "../outline/contract.ts";
import { findNextChapter, ensureVolumeOutlines } from "./pipeline.ts";
import { saveWritingGoal } from "../goals/store.ts";
import type { JobProgress } from "../jobs/runner.ts";

export interface AutopilotOptions {
  /** 写作目标：写到第几章停止 */
  until?: number;
  /** 全书目标字数，0 或未传表示不设字数目标 */
  targetWords?: number;
  /** 每批多少章（默认 10），写完一批会自动继续下一批 */
  chunkSize?: number;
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
}

/**
 * 目标式无人值守写作：
 * 以「写到第 N 章」和「全书目标字数」为约束，内部按 10 章一批推进，
 * 写完一批自动继续，直到任一目标达成、没有可写内容，或用户主动停止。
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
  saveWritingGoal(projectId, { untilChapter: target, targetWords }, db);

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

  const base = () => ({
    done: chunkDone,
    total: chunkSize,
    overallDone: written.length,
    target,
    wordTarget: targetWords,
  });

  for (;;) {
    if (ctx.signal.aborted) return { written, outlines, words: totalWords(), reason: "cancelled" };

    const words = totalWords();
    ctx.setProgress({ words, ...base() });
    // 字数目标先到也停，避免超出用户预算
    if (targetWords > 0 && words >= targetWords) {
      return { written, outlines, words, reason: "words" };
    }

    const next = findNextChapter(db, projectId, target);
    if (!next || next.idx > target) return { written, outlines, words, reason: "empty" };

    if (next.needsOutline && next.idx < 4) {
      throw new Error("第 1–3 章还没有章纲，先去「开篇方案」确认黄金三章");
    }

    if (next.needsOutline) {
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

    ctx.setProgress({
      message: `自动写第 ${next.idx} 章（目标第 ${target} 章，累计 ${written.length} 章）…`,
      current: next.idx,
      chars: 0,
      ...base(),
    });
    ctx.setLiveText("");
    const r = await writeChapter(
      {
        projectId,
        chapterIdx: next.idx,
        signal: ctx.signal,
        onDelta: (_delta, full) => {
          ctx.setLiveText(full);
          ctx.setProgress({ current: next.idx, chars: full.length });
        },
        onNotice: (message) => ctx.setProgress({ message, current: next.idx }),
      },
      db,
    );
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
    // 连续两章门禁失败就停：继续写只会把错误事实带进后文
    // 字数超限已被压缩流程处理过，不算「写错」，不应阻断巡航
    const hardFail = r.verdict === "fail" && r.gates.some((g) => g.status === "fail" && g.key !== "wordCeiling");
    consecutiveFail = hardFail ? consecutiveFail + 1 : 0;
    if (consecutiveFail >= 2) {
      return { written, outlines, words: totalWords(), reason: "blocked" };
    }
    if (stateOk) {
      // 章末结算：对契约/规则做一次定点对平，补不平会回滚并保留 needs_review
      const settled = await settleChapter(
        projectId,
        next.idx,
        {
          signal: ctx.signal,
          onProgress: (message) => ctx.setProgress({ message, current: next.idx }),
        },
        db,
      );
      if (settled.status === "unresolved") {
        settleFailed += 1;
        ctx.setProgress({
          message: `第 ${next.idx} 章结算未通过：${settled.note ?? "偏差未消"}`,
          current: next.idx,
        });
      }
    }
    written.push(next.idx);
    chunkDone += 1;

    ctx.setProgress({
      message: `第 ${next.idx} 章完成：${r.wordCount} 字（全书约 ${totalWords()} 字${
        targetWords > 0 ? ` / 目标 ${targetWords} 字` : ""
      }）${summaryFailed ? ` · 摘要失败 ${summaryFailed} 章` : ""}${stateFailed ? ` · 状态卡失败 ${stateFailed} 章` : ""}${settleFailed ? ` · 结算未通过 ${settleFailed} 章` : ""}`,
      current: next.idx,
      chars: r.wordCount,
      ...base(),
    });

    if (next.idx >= target) return { written, outlines, words: totalWords(), reason: "target" };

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
}
