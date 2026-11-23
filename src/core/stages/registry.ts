import type { Db } from "../db/driver.ts";

/**
 * stage 注册表：全系统唯一的「有哪些能力、依赖什么、监听什么字段」的真相源。
 * hub 卡片、门禁、stale 判定都从这里读，改口径只改这一处。
 */

export type StageId =
  | "brief"
  | "overview"
  | "overview.commit"
  | "opening.plan"
  | "opening.draft"
  | "opening.canon"
  | "outline"
  | "volume"
  | "chapter.outline"
  | "chapter"
  | "chapter.deslop";

export type StageGroup = "foundation" | "opening" | "spine" | "body";

export interface StageDep {
  stage: StageId;
  /** 一句话说明为什么需要它 */
  why: string;
  /** 软依赖：缺了也能跑，但会降级 */
  soft?: boolean;
  /**
   * 哪些状态算"满足"。默认只认 done。
   * 例如开篇契约只要写了 1 章就能抽，所以接受 needs_review。
   */
  accept?: ("done" | "needs_review" | "stale")[];
}

export interface StageDef {
  id: StageId;
  label: string;
  desc: string;
  group: StageGroup;
  deps: StageDep[];
  href: (projectId: string) => string;
  /** 生成时的成本量级，用于给用户预期 */
  cost: "cheap" | "std" | "heavy";
  /** 监听哪些字段：这些变了就要标 stale */
  watch?: (db: Db, projectId: string) => Record<string, string>;
}

const outlineHash = (db: Db, projectId: string) => {
  const ov = db
    .prepare(
      `SELECT revision, created_at FROM overview_commit WHERE project_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(projectId) as unknown as { revision: number; created_at: number } | undefined;
  const p = db.prepare(`SELECT world_digest_v FROM project WHERE id = ?`).get(projectId) as unknown as
    | { world_digest_v: number }
    | undefined;
  return {
    "overview.commit": ov ? `${ov.revision}:${ov.created_at}` : "none",
    "project.world_digest_v": String(p?.world_digest_v ?? 0),
  };
};

export const STAGES: StageDef[] = [
  {
    id: "brief",
    label: "立项方向",
    desc: "频道、题材、主角、金手指、爽点偏好",
    group: "foundation",
    deps: [],
    href: (id) => `/projects/new?id=${id}`,
    cost: "cheap",
  },
  {
    id: "overview",
    label: "总览 13 块",
    desc: "书名、简介、世界观、力量体系、人物、金手指",
    group: "foundation",
    deps: [{ stage: "brief", why: "没有立项信息无法生成设定" }],
    href: (id) => `/projects/${id}/overview`,
    cost: "std",
  },
  {
    id: "overview.commit",
    label: "提交设定",
    desc: "把 13 块草稿物化成结构化设定条目",
    group: "foundation",
    deps: [{ stage: "overview", why: "13 块需全部确认" }],
    href: (id) => `/projects/${id}/overview`,
    cost: "cheap",
  },
  {
    id: "opening.plan",
    label: "开篇方案（可选）",
    desc: "黄金三章的节拍表；不写也行，前 3 章可以直接由章纲出",
    group: "opening",
    deps: [{ stage: "overview.commit", why: "正文必须建立在已定稿的设定上" }],
    href: (id) => `/projects/${id}/opening`,
    cost: "std",
  },
  {
    id: "opening.draft",
    label: "黄金三章（可选）",
    desc: "前三章正文；也可以跳过，直接按章纲写第 1–3 章",
    group: "opening",
    deps: [
      { stage: "opening.plan", why: "没有节拍表时三章容易各自为战", soft: true },
      { stage: "overview.commit", why: "缺世界硬约束就无从校验" },
    ],
    href: (id) => `/projects/${id}/opening`,
    cost: "heavy",
  },
  {
    id: "opening.canon",
    label: "开篇契约",
    desc: "从正文抽取不可违背的设定",
    group: "opening",
    deps: [{ stage: "opening.draft", why: "要先有正文才能抽", accept: ["done", "needs_review"], soft: true }],
    href: (id) => `/projects/${id}/opening`,
    cost: "cheap",
  },
  {
    id: "outline",
    label: "全书大纲",
    desc: "一句话故事 + 三幕 + 卷骨架 + 伏笔计划",
    group: "spine",
    deps: [
      { stage: "overview.commit", why: "大纲必须遵守已定稿的设定" },
      // 开篇方案是可选的：只有真的写过前 3 章正文时，才必须承接那些正文
      { stage: "opening.canon", why: "已经写过前 3 章正文，大纲要承接它", soft: true },
    ],
    href: (id) => `/projects/${id}/outline`,
    cost: "std",
    watch: outlineHash,
  },
  {
    id: "volume",
    label: "卷纲",
    desc: "逐卷目标、核心冲突、关键节拍、卷末高潮与代价",
    group: "spine",
    deps: [{ stage: "outline", why: "卷纲要落在全书大纲的卷区间里" }],
    href: (id) => `/projects/${id}/outline`,
    cost: "std",
    watch: (db, projectId) => {
      const b = db
        .prepare(`SELECT updated_at FROM book_outline WHERE project_id = ?`)
        .get(projectId) as unknown as { updated_at: number } | undefined;
      const v = db
        .prepare(`SELECT count(*) AS c, max(updated_at) AS t FROM outline_volume WHERE project_id = ?`)
        .get(projectId) as unknown as { c: number; t: number | null };
      return {
        "book_outline.updated_at": String(b?.updated_at ?? 0),
        "outline_volume.skeleton": `${v.c}:${v.t ?? 0}`,
      };
    },
  },
  {
    id: "chapter.outline",
    label: "章纲",
    desc: "每章的目标、场景、出场、钩子、必达点",
    group: "spine",
    deps: [{ stage: "volume", why: "章纲要落在卷纲的节拍里" }],
    href: (id) => `/projects/${id}/chapters`,
    cost: "std",
    watch: (db, projectId) => {
      const v = db
        .prepare(`SELECT count(*) AS c, max(updated_at) AS t FROM outline_volume WHERE project_id = ?`)
        .get(projectId) as unknown as { c: number; t: number | null };
      return { "outline.volumes": `${v.c}:${v.t ?? 0}` };
    },
  },
  {
    id: "chapter",
    label: "正文",
    desc: "逐章生成，按章纲写",
    group: "body",
    deps: [
      { stage: "overview.commit", why: "缺世界铁律就没有一致性基准" },
      { stage: "chapter.outline", why: "没有章纲会写飞", soft: true },
    ],
    href: (id) => `/projects/${id}/chapters`,
    cost: "heavy",
  },
  {
    id: "chapter.deslop",
    label: "去 AI 味",
    desc: "按四遍流程改写，指标要真的降下来",
    group: "body",
    deps: [{ stage: "chapter", why: "先有正文" }],
    href: (id) => `/projects/${id}/chapters`,
    cost: "std",
  },
];

export const STAGE_MAP = new Map(STAGES.map((s) => [s.id, s]));

export function stageDef(id: StageId): StageDef {
  const d = STAGE_MAP.get(id);
  if (!d) throw new Error(`未知 stage: ${id}`);
  return d;
}
