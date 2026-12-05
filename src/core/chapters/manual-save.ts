import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";
import { countCjk } from "../quality/metrics.ts";
import { verifyContinuity } from "../continuity/verify.ts";
import { scrubBrokenChars } from "./sanitize.ts";
import { refreshChapterDerived } from "./derive.ts";
import { cleanChapterTitle } from "./title.ts";

/**
 * 人工保存正文的唯一入口。
 *
 * 写作台的单章 PATCH 与「手机同步 → 应用到电脑」都走这里，保证两条路的效果一致：
 * 校验规则、版本号、状态、章纲过期标记、派生数据重算、连续性自检都不能各写一份。
 */

export class ManualSaveError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 422) {
    super(message);
    this.name = "ManualSaveError";
    this.code = code;
    this.status = status;
  }
}

export interface ManualContentCheck {
  /** 清洗过 U+FFFD 并 trim 后的正文 */
  text: string;
  wordCount: number;
}

/**
 * 校验人工正文：太短（<200 汉字）或删减过猛（保留不足 40%）直接拒绝。
 * `prevWordCount` 是库里当前字数；新建章节传 0。
 */
export function validateManualContent(content: string, prevWordCount = 0): ManualContentCheck {
  // 人改的正文不重排、不去重，只把 U+FFFD 这类不可读字符清掉（前端会显示成 ◆ 或 �）
  const text = scrubBrokenChars(content).trim();
  const cjk = countCjk(text);
  if (cjk < 200) {
    throw new ManualSaveError("INVALID", "正文太短（不足 200 字），请确认内容后再保存", 422);
  }
  if (prevWordCount > 400 && cjk < prevWordCount * 0.4) {
    throw new ManualSaveError(
      "INVALID",
      `正文从 ${prevWordCount} 字删到 ${cjk} 字，幅度过大。如确实要大幅删改，请直接在这一章里删减并保留完整段落，或使用重新生成。`,
      422,
    );
  }
  return { text, wordCount: cjk };
}

export interface ApplyManualOptions {
  projectId: string;
  chapterIdx: number;
  content: string;
  /** chapter_version.note，默认「人工修改」 */
  note?: string;
  db?: Db;
  /** 保存后跑确定性规则自检（写作台用；批量同步可关掉省时间） */
  checkContinuity?: boolean;
  /** 是否重算摘要/状态卡/FTS；默认 true（配合 derive 决定是等还是后台跑） */
  refreshDerived?: boolean;
  /**
   * 派生数据（摘要 / 状态卡 / FTS）的重算时机：
   * - `background`（默认）：落库后立刻返回，摘要与状态卡在后台慢慢补——保存不再等模型；
   * - `await`：等重算完再返回（老行为，批量同步或测试需要确定性结果时用）；
   * - `skip`：完全不重算。
   */
  derive?: DeriveMode;
}

export type DeriveMode = "background" | "await" | "skip";

export interface ManualSaveResult {
  chapterId: string;
  version: number;
  wordCount: number;
  /** 这次保存顺手新建了 chapter 行（原本还没生成过正文） */
  created: boolean;
  ruleIssues: { type: string; description: string }[];
  /** 派生数据这次是怎么处理的 */
  derive: DeriveMode;
}

/** 同一章正在后台重算时不重复起任务（保存连点多下也不会堆一串模型调用） */
const inflightDerive = new Map<string, Promise<unknown>>();

function scheduleDerive(projectId: string, chapterIdx: number, db: Db, wordCount: number): void {
  const key = `${projectId}:${chapterIdx}`;
  if (inflightDerive.has(key)) return;
  const task = refreshChapterDerived(projectId, chapterIdx, db, { summary: wordCount > 200, state: wordCount > 200 })
    .catch(() => {
      // 后台任务失败不影响已经落库的正文；下一章写作时摘要缺失会被当成「没有摘要」处理
    })
    .finally(() => {
      inflightDerive.delete(key);
    });
  inflightDerive.set(key, task);
}

/** 等待所有后台派生任务结束（测试 / 退出前用；正常请求不需要调）。 */
export async function flushDeriveJobs(): Promise<void> {
  const pending = [...inflightDerive.values()];
  if (!pending.length) return;
  await Promise.allSettled(pending);
}

/** 手动保存：永远新增版本，不覆盖历史。 */
export async function applyManualContent(opts: ApplyManualOptions): Promise<ManualSaveResult> {
  const { projectId, chapterIdx } = opts;
  const db = opts.db ?? ensureMigrated();
  const note = opts.note ?? "人工修改";

  let ch = db
    .prepare(`SELECT id, current_version, word_count FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx) as unknown as
    | { id: string; current_version: number; word_count: number }
    | undefined;
  let created = false;

  // 允许在没生成过的情况下直接手写：章纲已有占位行，正文行按需创建
  if (!ch) {
    const oc = db
      .prepare(`SELECT goal FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(projectId, chapterIdx) as unknown as { goal: string } | undefined;
    const newId = ulid();
    const t0 = now();
    db.prepare(
      `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', 0, 'draft', 'manual', 1, ?, ?)`,
    ).run(newId, projectId, chapterIdx, cleanChapterTitle(oc?.goal ?? ""), t0, t0);
    ch = { id: newId, current_version: 1, word_count: 0 };
    created = true;
  }

  const prevWords = Number(ch.word_count ?? 0);
  const { text, wordCount } = validateManualContent(opts.content, prevWords);
  const version = created ? 1 : ch.current_version + 1;
  const t = now();

  db.prepare(
    `UPDATE chapter SET content = ?, word_count = ?, current_version = ?, status = 'needs_review', updated_at = ? WHERE id = ?`,
  ).run(text, wordCount, version, t, ch.id);
  db.prepare(
    `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`,
  ).run(ulid(), ch.id, version, text, wordCount, note, t);
  // 正文变了，反推出的章纲就过期了
  db.prepare(
    `UPDATE outline_chapter SET status = 'needs_resync', updated_at = ? WHERE project_id = ? AND chapter_idx = ?`,
  ).run(t, projectId, chapterIdx);

  // 手改后必须重算派生数据：旧摘要/状态卡/台账缓存/FTS 都会继续误导下一章。
  // 默认后台跑：保存本身只做落库与版本，不再等模型（原来一次保存要 40 秒）。
  const derive: DeriveMode = opts.derive ?? (opts.refreshDerived === false ? "skip" : "background");
  if (derive === "await") {
    await refreshChapterDerived(projectId, chapterIdx, db, { summary: wordCount > 200, state: wordCount > 200 });
  } else if (derive === "background") {
    scheduleDerive(projectId, chapterIdx, db, wordCount);
  }

  // 保存后立刻跑确定性规则自检：只报告，不撤销保存；有硬冲突时保持 needs_review
  let ruleIssues: { type: string; description: string }[] = [];
  if (opts.checkContinuity) {
    try {
      ruleIssues = verifyContinuity(projectId, db, { from: chapterIdx, to: chapterIdx })
        .filter((i) => i.severity === "error")
        .map((i) => ({ type: i.type, description: i.description }));
    } catch {
      ruleIssues = [];
    }
  }

  return { chapterId: ch.id, version, wordCount, created, ruleIssues, derive };
}
