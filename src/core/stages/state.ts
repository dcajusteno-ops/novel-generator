import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { HEARTBEAT_STALE_MS } from "../jobs/runner.ts";
import { STAGES, type StageDef, type StageId } from "./registry.ts";
import { now } from "../util/id.ts";

export type StageStatus = "locked" | "ready" | "running" | "needs_review" | "done" | "stale";

export interface StageInfo {
  id: StageId;
  label: string;
  desc: string;
  group: StageDef["group"];
  href: string;
  cost: StageDef["cost"];
  status: StageStatus;
  /** 卡片右上角的数字/状态短语 */
  detail: string;
  /** 为什么锁着 */
  blockedBy?: { label: string; href: string }[];
  /** 变了什么 */
  staleReasons?: string[];
}

function count(db: Db, sql: string, ...args: (string | number)[]): number {
  const row = db.prepare(sql).get(...args) as unknown as { c: number } | undefined;
  return row?.c ?? 0;
}

function hashOf(v: string): string {
  let h = 2166136261;
  for (let i = 0; i < v.length; i++) {
    h ^= v.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

/** 生成完成后调用：把当时消费的字段快照下来，供之后判 stale */
export function recordWatchHashes(projectId: string, stage: StageId, db: Db = ensureMigrated()): void {
  const def = STAGES.find((s) => s.id === stage);
  if (!def?.watch) return;
  const current = def.watch(db, projectId);
  const t = now();
  const stmt = db.prepare(
    `INSERT INTO artifact_watch_hash (project_id, stage, scope_key, watch_path, hash)
     VALUES (?, ?, '', ?, ?)
     ON CONFLICT(project_id, stage, scope_key, watch_path) DO UPDATE SET hash = excluded.hash`,
  );
  for (const [k, v] of Object.entries(current)) stmt.run(projectId, stage, k, hashOf(v));
  void t;
}

/** 比对快照，返回变化的字段说明；空数组表示没变 */
export function staleReasons(projectId: string, stage: StageId, db: Db = ensureMigrated()): string[] {
  const def = STAGES.find((s) => s.id === stage);
  if (!def?.watch) return [];
  const current = def.watch(db, projectId);
  const rows = db
    .prepare(`SELECT watch_path, hash FROM artifact_watch_hash WHERE project_id = ? AND stage = ?`)
    .all(projectId, stage) as unknown as { watch_path: string; hash: string }[];
  if (rows.length === 0) return [];
  const stored = new Map(rows.map((r) => [r.watch_path, r.hash]));
  const out: string[] = [];
  for (const [k, v] of Object.entries(current)) {
    const old = stored.get(k);
    if (old !== undefined && old !== hashOf(v)) out.push(k);
  }
  return out;
}

const REASON_LABEL: Record<string, string> = {
  "overview.commit": "总览已重新提交",
  "project.world_digest_v": "世界设定已更新",
  "outline.volumes": "卷纲已改动",
  "book_outline.updated_at": "全书大纲已更新",
  "outline_volume.skeleton": "卷骨架已更新",
};

/**
 * 全景状态：一次算完所有卡片。
 * 判定顺序：running → locked → needs_review → stale → done → ready
 * （running 最优先，因为它是"正在发生的事"）
 */
export function computeStages(projectId: string, db: Db = ensureMigrated()): StageInfo[] {
  const project = db
    .prepare(`SELECT phase, status FROM project WHERE id = ?`)
    .get(projectId) as unknown as { phase: string; status: string } | undefined;

  const briefDone = count(db, `SELECT count(*) c FROM project_brief WHERE project_id = ? AND status = 'confirmed'`, projectId) > 0;
  const commitDone = count(db, `SELECT count(*) c FROM overview_commit WHERE project_id = ?`, projectId) > 0;
  const draftRow = db
    .prepare(
      `SELECT id, status FROM overview_draft WHERE project_id = ? AND status IN ('draft','committed') ORDER BY revision DESC LIMIT 1`,
    )
    .get(projectId) as unknown as { id: string; status: string } | undefined;
  const blockTotal = draftRow
    ? count(db, `SELECT count(*) c FROM overview_block WHERE draft_id = ?`, draftRow.id)
    : 0;
  const blockConfirmed = draftRow
    ? count(db, `SELECT count(*) c FROM overview_block WHERE draft_id = ? AND status = 'confirmed'`, draftRow.id)
    : 0;

  const planRow = db
    .prepare(`SELECT status FROM opening_plan WHERE project_id = ? AND status IN ('draft','confirmed') ORDER BY revision DESC LIMIT 1`)
    .get(projectId) as unknown as { status: string } | undefined;
  const planConfirmed = planRow?.status === "confirmed";

  const written = db
    .prepare(`SELECT chapter_idx, word_count FROM chapter WHERE project_id = ? AND word_count > 300 ORDER BY chapter_idx`)
    .all(projectId) as unknown as { chapter_idx: number; word_count: number }[];
  const openingWritten = written.filter((c) => c.chapter_idx <= 3).length;
  const canonDone = count(db, `SELECT count(*) c FROM opening_canon WHERE project_id = ?`, projectId) > 0;

  const volumes = count(db, `SELECT count(*) c FROM outline_volume WHERE project_id = ?`, projectId);
  const bookOutlineDone =
    count(db, `SELECT count(*) c FROM book_outline WHERE project_id = ?`, projectId) > 0;
  const volumeDetails = count(
    db,
    `SELECT count(*) c FROM outline_volume v
      WHERE v.project_id = ?
        AND (EXISTS (SELECT 1 FROM volume_outline vo WHERE vo.project_id = v.project_id AND vo.volume_idx = v.idx)
             OR (v.climax_json IS NOT NULL AND v.climax_json NOT IN ('', '{}'))
             OR (v.beats_json IS NOT NULL AND v.beats_json NOT IN ('', '[]')))`,
    projectId,
  );
  const chapterOutlines = count(
    db,
    `SELECT count(*) c FROM outline_chapter WHERE project_id = ? AND source IN ('planned','derived','opening')`,
    projectId,
  );
  const totalChapters = (db.prepare(`SELECT target_chapters FROM project WHERE id = ?`).get(projectId) as unknown as {
    target_chapters: number;
  })?.target_chapters ?? 60;
  const deslopped = count(db, `SELECT count(*) c FROM chapter WHERE project_id = ? AND status = 'deslopped'`, projectId);
  // 只认心跳还新鲜的 running 行（与 jobs/runner 的判据一致）：
  // 进程崩溃/被杀后残留的 running 行不应该把阶段永远锁在「运行中」。
  const running = db
    .prepare(
      `SELECT stage FROM generation_task
        WHERE project_id = ? AND status = 'running'
          AND COALESCE(heartbeat_at, updated_at) >= ?`,
    )
    .all(projectId, now() - HEARTBEAT_STALE_MS) as unknown as { stage: string }[];

  function artifactOf(id: StageId): { status: StageStatus; detail: string } {
    switch (id) {
      case "brief":
        return briefDone ? { status: "done", detail: "已确认 6 步" } : { status: "ready", detail: "未开始" };
      case "overview":
        if (commitDone && draftRow?.status === "committed") return { status: "done", detail: "13 块已提交" };
        if (draftRow) return { status: "needs_review", detail: `${blockConfirmed}/${blockTotal || 13} 块已确认` };
        return { status: "ready", detail: "未生成" };
      case "overview.commit":
        return commitDone ? { status: "done", detail: "设定已物化" } : { status: "ready", detail: "待提交" };
      case "opening.plan":
        if (planConfirmed) return { status: "done", detail: "方案已确认" };
        if (planRow) return { status: "needs_review", detail: "草稿待确认" };
        return { status: "ready", detail: "未生成" };
      case "opening.draft":
        if (openingWritten >= 3) return { status: "done", detail: "3/3 章" };
        if (openingWritten > 0) return { status: "needs_review", detail: `${openingWritten}/3 章` };
        return { status: "ready", detail: "0/3 章" };
      case "opening.canon":
        return canonDone ? { status: "done", detail: "契约已抽取" } : { status: "ready", detail: "未抽取" };
      case "outline":
        if (bookOutlineDone && volumes > 0) return { status: "done", detail: `${volumes} 卷骨架` };
        // 旧版合并大纲：仍视为已完成，但详情里标明，避免把已有项目锁死
        if (volumes > 0) return { status: "done", detail: `${volumes} 卷（旧版合并）` };
        return { status: "ready", detail: "未生成" };
      case "volume":
        if (volumes === 0) return { status: "ready", detail: "未生成" };
        if (volumeDetails >= volumes) return { status: "done", detail: `${volumeDetails}/${volumes} 卷` };
        if (volumeDetails > 0) return { status: "needs_review", detail: `${volumeDetails}/${volumes} 卷` };
        return { status: "ready", detail: `0/${volumes} 卷` };
      case "chapter.outline":
        if (chapterOutlines > 0) {
          return {
            status: chapterOutlines >= totalChapters ? "done" : "needs_review",
            detail: `${chapterOutlines}/${totalChapters} 章`,
          };
        }
        return { status: "ready", detail: "未生成" };
      case "chapter": {
        const n = written.length;
        if (n === 0) return { status: "ready", detail: `0/${totalChapters}` };
        return { status: n >= totalChapters ? "done" : "needs_review", detail: `${n}/${totalChapters} 章` };
      }
      case "chapter.deslop":
        if (deslopped === 0) return { status: "ready", detail: "未处理" };
        return { status: "done", detail: `${deslopped} 章已处理` };
      default:
        return { status: "ready", detail: "" };
    }
  }

  const seen = new Map<StageId, StageInfo>();

  for (const def of STAGES) {
    const a = artifactOf(def.id);

    // 依赖检查
    const blocked: { label: string; href: string }[] = [];
    for (const dep of def.deps) {
      if (dep.soft) continue;
      const depInfo = seen.get(dep.stage);
      const accept = dep.accept ?? ["done"];
      if (depInfo && !accept.includes(depInfo.status as "done" | "needs_review" | "stale")) {
        blocked.push({ label: depInfo.label, href: depInfo.href });
      }
    }

    let status = a.status;
    if (running.some((r) => r.stage === def.id)) status = "running";
    else if (blocked.length > 0) status = "locked";
    else if (a.status === "done") {
      const reasons = staleReasons(projectId, def.id, db);
      if (reasons.length > 0) status = "stale";
      seen.set(def.id, {
        id: def.id,
        label: def.label,
        desc: def.desc,
        group: def.group,
        href: def.href(projectId),
        cost: def.cost,
        status,
        detail: a.detail,
        staleReasons: reasons.map((r) => REASON_LABEL[r] ?? r),
      });
      continue;
    }

    seen.set(def.id, {
      id: def.id,
      label: def.label,
      desc: def.desc,
      group: def.group,
      href: def.href(projectId),
      cost: def.cost,
      status,
      detail: a.detail,
      blockedBy: blocked.length ? blocked : undefined,
    });
  }

  return [...seen.values()];
}

/** 完成度：按"阻塞力"加权，正文占比最小但最耗时 */
export function completeness(list: StageInfo[]): number {
  const w: Partial<Record<StageId, number>> = {
    brief: 10,
    overview: 18,
    "overview.commit": 6,
    "opening.plan": 12,
    "opening.draft": 18,
    "opening.canon": 4,
    outline: 10,
    volume: 8,
    "chapter.outline": 10,
    "chapter": 8,
    "chapter.deslop": 2,
  };
  let sum = 0;
  let max = 0;
  for (const s of list) {
    const weight = w[s.id] ?? 1;
    max += weight;
    if (s.status === "done" || s.status === "stale") sum += weight;
    else if (s.status === "needs_review") sum += weight * 0.5;
    else if (s.status === "running") sum += weight * 0.3;
  }
  return max === 0 ? 0 : Math.round((sum / max) * 100);
}

/** 全屏只给一条「下一步」 */
export function nextAction(list: StageInfo[]): { stage: StageInfo; why: string } | null {
  // 开篇方案是可选支线：不放进「下一步」，否则每条新书都会被它拦住；
  // 想写黄金三章的，自己从侧栏进去就行。
  const order: StageId[] = ["brief", "overview", "overview.commit", "outline", "volume", "chapter.outline", "chapter"];
  for (const id of order) {
    const s = list.find((x) => x.id === id);
    if (!s) continue;
    if (s.status === "ready") {
      const whyMap: Partial<Record<StageId, string>> = {
        brief: "先把方向定下来，后面的设定才有依据",
        overview: "立项已确认，接下来生成 13 块完整设定",
        "overview.commit": "13 块已确认，提交后会变成结构化设定条目",
        "opening.plan": "总览已定稿，这是进入正文的必经关口",
        "opening.draft": "方案已确认，可以开写前三章了",
        "opening.canon": "正文已写完，抽取不可违背的契约",
        outline: "开篇契约已就位，大纲要承接正文",
        volume: "全书大纲已定，逐卷把骨架拆成可写的卷纲",
        "chapter.outline": "卷纲已定，把卷拆成章",
        chapter: "章纲已就位，可以逐章写了",
      };
      return { stage: s, why: whyMap[id] ?? s.desc };
    }
    if (s.status === "stale") return { stage: s, why: `依据已更新，建议重生成（${s.staleReasons?.join("、")}）` };
    if (s.status === "needs_review") return { stage: s, why: "有产出待你审阅" };
  }
  return null;
}
