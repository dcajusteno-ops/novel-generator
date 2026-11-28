import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { extractChapterState } from "../state/state.ts";
import { digestChapter } from "./digest.ts";
import { settleChapter } from "./settle.ts";
import { summarizeChapter } from "./summary.ts";
import { writeChapter, type WriteResult } from "./write.ts";

/**
 * 门禁里「这一章本身写错了」的项：必达点没落地、事实冲突、视角乱切、结尾截断、开头没有冲突。
 * 其它项（字数上限、对话占比、AI 味、超长段、专名、章末平收、零散的重复句）属于风格项，
 * 重写一遍未必更好，还会白白多花一轮时间，所以不触发自动重写。
 */
const RETRY_GATE_KEYS = new Set(["event", "consistency", "pov", "complete", "opening"]);

export interface ReworkGate {
  key: string;
  status: string;
  name: string;
  value: string;
}

export interface ReworkDecision {
  needed: boolean;
  reasons: string[];
}

export interface ReworkOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  onDelta?: (delta: string, full: string) => void;
}

export interface ReworkResult {
  wrote: WriteResult;
  settleStatus: string;
  reasons: string[];
}

/**
 * 判断这一章要不要「重新生成」一遍：
 * 章末结算没对平，或者门禁里「必达点没落地 / 事实冲突 / 视角切换 / 复读 / 章末断章」这类硬项挂了。
 */
export function decideRework(input: {
  settleStatus?: string | null;
  verdict?: string;
  gates?: ReworkGate[];
}): ReworkDecision {
  const reasons: string[] = [];
  if (input.settleStatus === "unresolved") reasons.push("章末结算没对平");
  const failed = (input.gates ?? []).filter((g) => g.status === "fail" && RETRY_GATE_KEYS.has(g.key));
  for (const g of failed.slice(0, 3)) reasons.push(`${g.name}：${g.value}`);
  return { needed: reasons.length > 0, reasons };
}

/** 项目级开关：默认开，app_config 里 `auto_rework:<projectId>` 写成 off 就关掉 */
export function autoReworkEnabled(projectId: string, db: Db = ensureMigrated()): boolean {
  const row = db
    .prepare(`SELECT value_json FROM app_config WHERE key = ?`)
    .get(`auto_rework:${projectId}`) as unknown as { value_json: string } | undefined;
  return row?.value_json !== "off";
}

/**
 * 重写一章：走和「重新生成」按钮同一条 writeChapter，
 * 因此右侧面板上没做到的项（门禁失败 / 必达点 / 结算偏差）会自动写进要求。
 * 重写完重抽摘要与状态卡，再结算一次，返回最新结果给调用方判断。
 */
export async function reworkChapter(
  projectId: string,
  chapterIdx: number,
  opts: ReworkOptions,
  db: Db = ensureMigrated(),
): Promise<ReworkResult> {
  const wrote = await writeChapter(
    {
      projectId,
      chapterIdx,
      signal: opts.signal,
      onDelta: opts.onDelta,
      onNotice: (message) => opts.onProgress?.(message),
    },
    db,
  );

  opts.onProgress?.(`第 ${chapterIdx} 章已重写：${wrote.wordCount} 字，正在重抽摘要与状态卡…`);
  let stateOk = false;
  try {
    stateOk = (await digestChapter(projectId, chapterIdx, db, { signal: opts.signal })) !== null;
  } catch {
    stateOk = false;
  }
  if (!stateOk) {
    await summarizeChapter(projectId, chapterIdx, db).catch(() => false);
    try {
      stateOk = (await extractChapterState(projectId, chapterIdx, db, { signal: opts.signal })) !== null;
    } catch {
      stateOk = false;
    }
  }

  let settleStatus = "skipped";
  if (stateOk) {
    opts.onProgress?.(`第 ${chapterIdx} 章：正在重跑章末结算…`);
    const settled = await settleChapter(
      projectId,
      chapterIdx,
      { signal: opts.signal, stateFresh: true, onProgress: (message) => opts.onProgress?.(message) },
      db,
    );
    settleStatus = settled.status;
  }
  return { wrote, settleStatus, reasons: [] };
}
