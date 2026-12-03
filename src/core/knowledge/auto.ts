import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now } from "../util/id.ts";
import { getLlmConfig } from "../config/store.ts";
import { isConfigUsable } from "../llm/providers.ts";
import { findRunningJob, startJob } from "../jobs/runner.ts";
import { confirmEntries, countEntries, scanMentions, syncKnowledge, type KbSyncResult } from "./knowledge.ts";
import { extractKnowledge } from "./extract.ts";

/**
 * 知识库自动维护：以前「同步既有设定 / 从正文抽取 / 扫正文引用」都得自己点，
 * 忘了点知识库就一直是空的，写作时【知识库】段等于没起作用。
 *
 * 现在：
 * - 每写完一章：增量同步（人物 / 设定 / 金手指 / 全书事实 / 伏笔 / 开篇契约）→ 新词条立刻可用；
 * - 每写满 N 章：后台从这几章正文抽新词条（草稿），默认再自动转正史，不用人再点一次；
 * - 引用统计本来就随章节落库自动刷（refreshMentionsForChapter），这里抽完再补刷抽取范围。
 *
 * 首次启用时抽取游标停在「当前已写到的章」，不会把历史几十上百万字一次性丢给模型；
 * 历史正文想补抽，页面上「从正文抽取」按钮随时可以手动跑一次。
 */

export interface KbAutoSettings {
  /** 总开关：关掉就完全回到手动模式 */
  enabled: boolean;
  /** 每写完一章自动同步既有设定（确定性，不调模型） */
  sync: boolean;
  /** 每写满 everyChapters 章自动从正文抽取新词条（调模型） */
  extract: boolean;
  /** 自动抽取的章数间隔 */
  everyChapters: number;
  /** 抽出来的草稿是否自动转正史（否则留在「草稿」等你确认） */
  autoApprove: boolean;
  /** 上次成功同步的时间 */
  lastSyncAt: number;
  /** 上次成功抽取的时间 */
  lastExtractAt: number;
  /** 自动抽取游标：已经抽到第几章；-1 表示还没初始化 */
  lastExtractChapter: number;
}

export const KB_AUTO_CHAPTER_RANGE = [1, 100] as const;

export const KB_AUTO_DEFAULTS: KbAutoSettings = {
  enabled: true,
  sync: true,
  extract: true,
  everyChapters: 10,
  autoApprove: true,
  lastSyncAt: 0,
  lastExtractAt: 0,
  lastExtractChapter: -1,
};

function key(projectId: string): string {
  return `kb_auto:${projectId}`;
}

function clampEvery(n: unknown, fallback: number): number {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(KB_AUTO_CHAPTER_RANGE[1], Math.max(KB_AUTO_CHAPTER_RANGE[0], v));
}

export type KbAutoPatch = Partial<
  Pick<KbAutoSettings, "enabled" | "sync" | "extract" | "everyChapters" | "autoApprove" | "lastSyncAt" | "lastExtractAt" | "lastExtractChapter">
>;

export function getKbAutoSettings(projectId: string, db: Db = ensureMigrated()): KbAutoSettings {
  const row = db.prepare(`SELECT value_json FROM app_config WHERE key = ?`).get(key(projectId)) as unknown as
    | { value_json: string }
    | undefined;
  if (!row) return { ...KB_AUTO_DEFAULTS };
  let v: Record<string, unknown> = {};
  try {
    v = JSON.parse(row.value_json) as Record<string, unknown>;
  } catch {
    v = {};
  }
  const num = (x: unknown, fallback: number) => {
    const n = Math.floor(Number(x));
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    enabled: v.enabled === undefined ? KB_AUTO_DEFAULTS.enabled : Boolean(v.enabled),
    sync: v.sync === undefined ? KB_AUTO_DEFAULTS.sync : Boolean(v.sync),
    extract: v.extract === undefined ? KB_AUTO_DEFAULTS.extract : Boolean(v.extract),
    everyChapters: clampEvery(v.everyChapters, KB_AUTO_DEFAULTS.everyChapters),
    autoApprove: v.autoApprove === undefined ? KB_AUTO_DEFAULTS.autoApprove : Boolean(v.autoApprove),
    lastSyncAt: Math.max(0, num(v.lastSyncAt, 0)),
    lastExtractAt: Math.max(0, num(v.lastExtractAt, 0)),
    lastExtractChapter: num(v.lastExtractChapter, -1),
  };
}

export function saveKbAutoSettings(projectId: string, patch: KbAutoPatch, db: Db = ensureMigrated()): KbAutoSettings {
  const prev = getKbAutoSettings(projectId, db);
  const next: KbAutoSettings = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
    sync: typeof patch.sync === "boolean" ? patch.sync : prev.sync,
    extract: typeof patch.extract === "boolean" ? patch.extract : prev.extract,
    everyChapters: patch.everyChapters === undefined ? prev.everyChapters : clampEvery(patch.everyChapters, prev.everyChapters),
    autoApprove: typeof patch.autoApprove === "boolean" ? patch.autoApprove : prev.autoApprove,
    lastSyncAt: patch.lastSyncAt === undefined ? prev.lastSyncAt : Math.max(0, Math.floor(Number(patch.lastSyncAt) || 0)),
    lastExtractAt: patch.lastExtractAt === undefined ? prev.lastExtractAt : Math.max(0, Math.floor(Number(patch.lastExtractAt) || 0)),
    lastExtractChapter:
      patch.lastExtractChapter === undefined ? prev.lastExtractChapter : Math.floor(Number(patch.lastExtractChapter)) || 0,
  };
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key(projectId), JSON.stringify(next), now());
  return next;
}

/** 已写到第几章（按有正文的章节算） */
export function lastWrittenChapter(projectId: string, db: Db = ensureMigrated()): number {
  const row = db
    .prepare(`SELECT max(chapter_idx) AS m FROM chapter WHERE project_id = ? AND word_count > 300`)
    .get(projectId) as unknown as { m: number | null } | undefined;
  return Math.max(0, Math.floor(Number(row?.m ?? 0)));
}

export interface KbAutoState {
  settings: KbAutoSettings;
  /** 全书已写到第几章 */
  lastWrittenChapter: number;
  /** 自动抽取已经覆盖到第几章（首次启用时=当时的已写章数） */
  extractCursor: number;
  /** 距上次抽取又多写了多少章 */
  pendingChapters: number;
  /** 下一次会自动抽取的章号区间 */
  nextRange: [number, number] | null;
  due: boolean;
  entries: number;
  drafts: number;
  extracting: boolean;
  /** 现在没在抽的原因（给人看的一句话） */
  blockedReason: string | null;
}

function rangeInts(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
}

export function kbAutoState(projectId: string, db: Db = ensureMigrated()): KbAutoState {
  const settings = getKbAutoSettings(projectId, db);
  const lastWritten = lastWrittenChapter(projectId, db);
  const cursor = settings.lastExtractChapter >= 0 ? settings.lastExtractChapter : lastWritten;
  const pending = Math.max(0, lastWritten - cursor);
  const due = settings.enabled && settings.extract && settings.lastExtractChapter >= 0 && pending >= settings.everyChapters;
  const extracting = Boolean(findRunningJob(projectId, "knowledge.extract", db));

  let blockedReason: string | null = null;
  if (!settings.enabled) blockedReason = "自动维护已关闭";
  else if (!settings.extract) blockedReason = "自动抽取已关闭";
  else if (extracting) blockedReason = "正在抽取";
  else if (settings.lastExtractChapter < 0) blockedReason = `从第 ${lastWritten} 章之后开始自动抽取`;
  else if (pending < settings.everyChapters) blockedReason = `还差 ${settings.everyChapters - pending} 章触发下一批`;
  else if (!isConfigUsable(getLlmConfig(db))) blockedReason = "未配置模型，抽取无法运行";

  const from = cursor + 1;
  const to = Math.min(lastWritten, from + settings.everyChapters * 3 - 1);
  const nextRange: [number, number] | null = lastWritten >= from ? [from, to] : null;

  return {
    settings,
    lastWrittenChapter: lastWritten,
    extractCursor: cursor,
    pendingChapters: pending,
    nextRange: due ? nextRange : null,
    due,
    entries: countEntries(projectId, db),
    drafts: countEntries(projectId, db, { status: "draft" }),
    extracting,
    blockedReason,
  };
}

/**
 * 增量同步来源表 → 词条。默认遵守开关；force=true 时无视开关立即跑（页面「立即维护」用）。
 * 增量同步只处理上次之后有变动的来源行，每章调用开销可忽略；第一次是全量（构建初始知识库）。
 */
export function runKbAutoSync(
  projectId: string,
  db: Db = ensureMigrated(),
  opts: { force?: boolean } = {},
): { synced: boolean; result?: KbSyncResult } {
  const settings = getKbAutoSettings(projectId, db);
  if (!opts.force && (!settings.enabled || !settings.sync)) return { synced: false };
  // 以开始时间为界：期间新写入的来源行下一轮会再同步一次，不会漏
  const startTs = now();
  const result = syncKnowledge(projectId, db, { sinceTs: settings.lastSyncAt });
  saveKbAutoSettings(projectId, { lastSyncAt: Math.max(0, startTs - 1) }, db);
  return { synced: true, result };
}

export interface AutoExtractOutcome {
  started: boolean;
  reason: string;
  taskId?: string;
  range?: [number, number];
}

/** 抽取任务体：抽指定章 →（可选）自动确认草稿 → 补刷引用 → 推进游标 */
function extractRangeJob(projectId: string, from: number, to: number) {
  const chapters = rangeInts(from, to);
  return async ({
    setProgress,
    signal,
  }: {
    setProgress: (p: { message?: string; done?: number; total?: number; current?: number }) => void;
    signal: AbortSignal;
  }) => {
    const jdb = ensureMigrated();
    const result = await extractKnowledge(projectId, { setProgress, signal }, jdb, { chapters });
    let confirmed = 0;
    if (getKbAutoSettings(projectId, jdb).autoApprove) {
      try {
        confirmed = confirmEntries(projectId, jdb).confirmed;
      } catch {
        /* 自动确认失败就留在草稿，用户仍能看到 */
      }
    }
    try {
      scanMentions(projectId, jdb, { chapterRange: [from, to] });
    } catch {
      /* 引用统计失败不影响词条 */
    }
    saveKbAutoSettings(projectId, { lastExtractAt: now(), lastExtractChapter: to }, jdb);
    setProgress({
      message: `第 ${from}-${to} 章抽取完成：新增 ${result.created} 条，更新 ${result.updated} 条${
        confirmed ? `，自动确认 ${confirmed} 条草稿` : ""
      }`,
    });
    return { ...result, confirmed, range: [from, to] };
  };
}

/**
 * 满足条件时启动一次后台抽取（不阻塞调用方，任务失败只体现在任务记录里）。
 * 条件：自动维护开 + 自动抽取开 + 距上次抽取已写满 everyChapters 章 + 没有正在跑的抽取任务 + 配了模型。
 */
export function maybeAutoExtract(projectId: string, db: Db = ensureMigrated()): AutoExtractOutcome {
  const settings = getKbAutoSettings(projectId, db);
  if (!settings.enabled) return { started: false, reason: "自动维护已关闭" };
  if (!settings.extract) return { started: false, reason: "自动抽取已关闭" };

  const lastWritten = lastWrittenChapter(projectId, db);
  if (settings.lastExtractChapter < 0) {
    // 首次启用：游标停在当前章，历史正文不自动回抽（想补可用页面上的「从正文抽取」）
    saveKbAutoSettings(projectId, { lastExtractChapter: lastWritten }, db);
    return { started: false, reason: `已从第 ${lastWritten} 章之后开始自动抽取` };
  }
  const pending = lastWritten - settings.lastExtractChapter;
  if (pending < settings.everyChapters) {
    return { started: false, reason: `还差 ${settings.everyChapters - pending} 章` };
  }
  if (findRunningJob(projectId, "knowledge.extract", db)) return { started: false, reason: "已有抽取任务在跑" };
  if (!isConfigUsable(getLlmConfig(db))) return { started: false, reason: "未配置模型" };

  const from = settings.lastExtractChapter + 1;
  // 一次最多追 3 倍间隔，避免积压后单任务过大
  const to = Math.min(lastWritten, from + settings.everyChapters * 3 - 1);
  const job = startJob(
    {
      projectId,
      stage: "knowledge.extract",
      scopeKey: `auto:${from}-${to}`,
      run: extractRangeJob(projectId, from, to),
    },
    db,
  );
  return { started: true, reason: "已提交后台抽取", taskId: job.id, range: [from, to] };
}

/** 页面「立即维护」：强制同步 + 视情况立刻抽一批（把「差几章」放宽到 1 章，但不改用户设置） */
export function runKbAutoMaintenance(
  projectId: string,
  db: Db = ensureMigrated(),
): { sync: KbSyncResult | null; extract: AutoExtractOutcome } {
  const sync = runKbAutoSync(projectId, db, { force: true }).result ?? null;
  const settings = getKbAutoSettings(projectId, db);
  const lastWritten = lastWrittenChapter(projectId, db);
  const enabledExtract = settings.enabled && settings.extract && settings.lastExtractChapter >= 0;
  const pending = enabledExtract ? lastWritten - settings.lastExtractChapter : 0;
  if (enabledExtract && pending >= 1 && !findRunningJob(projectId, "knowledge.extract", db) && isConfigUsable(getLlmConfig(db))) {
    const from = settings.lastExtractChapter + 1;
    const to = Math.min(lastWritten, from + settings.everyChapters * 3 - 1);
    const job = startJob(
      {
        projectId,
        stage: "knowledge.extract",
        scopeKey: `auto:${from}-${to}`,
        run: extractRangeJob(projectId, from, to),
      },
      db,
    );
    return { sync, extract: { started: true, reason: "已提交后台抽取", taskId: job.id, range: [from, to] } };
  }
  return { sync, extract: maybeAutoExtract(projectId, db) };
}

/**
 * 一章正文落库后调用（write.ts 里挂的钩子）：增量同步 + 视情况起后台抽取。
 * 任何失败都不能影响正文落库。
 */
export function afterChapterWritten(projectId: string, chapterIdx: number, db: Db = ensureMigrated()): void {
  void chapterIdx;
  const settings = getKbAutoSettings(projectId, db);
  if (!settings.enabled) return;
  if (settings.sync) {
    try {
      runKbAutoSync(projectId, db);
    } catch {
      /* 同步失败不影响正文 */
    }
  }
  try {
    maybeAutoExtract(projectId, db);
  } catch {
    /* 抽取启动失败不影响正文 */
  }
}
