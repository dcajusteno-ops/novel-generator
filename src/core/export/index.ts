import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { getProject } from "../db/repos/project.ts";
import { DATA_DIR } from "../config/paths.ts";

export type ExportFormat = "md" | "txt" | "skill-bundle";

export interface ExportResult {
  format: ExportFormat;
  /** 单文件格式返回内容片段，bundle 返回目录 */
  path?: string;
  files?: string[];
  chars: number;
  chapters: number;
}

export function loadProjectBundle(projectId: string, db: Db) {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");

  const volumes = db
    .prepare(`SELECT idx, title, from_chapter, to_chapter, goal, climax_json FROM outline_volume WHERE project_id = ? ORDER BY idx`)
    .all(projectId) as unknown as {
    idx: number;
    title: string;
    from_chapter: number;
    to_chapter: number;
    goal: string;
    climax_json: string | null;
  }[];

  const chapters = db
    .prepare(
      `SELECT c.chapter_idx, c.title, c.content, c.word_count, o.goal, o.hook_type, o.hook_text, o.must_hit_json
         FROM chapter c LEFT JOIN outline_chapter o
           ON o.project_id = c.project_id AND o.chapter_idx = c.chapter_idx
        WHERE c.project_id = ? AND c.word_count > 0 ORDER BY c.chapter_idx`,
    )
    .all(projectId) as unknown as {
    chapter_idx: number;
    title: string;
    content: string;
    word_count: number;
    goal: string | null;
    hook_type: string | null;
    hook_text: string | null;
    must_hit_json: string | null;
  }[];

  const settings = db
    .prepare(`SELECT kind, title, summary, content, constraint_text, consequence FROM setting_entry WHERE project_id = ? ORDER BY kind, key`)
    .all(projectId) as unknown as {
    kind: string;
    title: string;
    summary: string;
    content: string;
    constraint_text: string | null;
    consequence: string | null;
  }[];

  const chars = db
    .prepare(`SELECT name, role, profile_json, state_json FROM character WHERE project_id = ? ORDER BY role, name`)
    .all(projectId) as unknown as { name: string; role: string; profile_json: string; state_json: string }[];

  const gf = db.prepare(`SELECT name, summary, rules_json FROM golden_finger WHERE project_id = ?`).get(projectId) as unknown as
    | { name: string; summary: string; rules_json: string }
    | undefined;

  const arcs = db
    .prepare(`SELECT kind, summary FROM story_arc WHERE project_id = ? ORDER BY ordinal`)
    .all(projectId) as unknown as { kind: string; summary: string }[];

  const foreshadows = db
    .prepare(`SELECT key, plant_chapter, due_chapter, status, note FROM foreshadow WHERE project_id = ? ORDER BY plant_chapter`)
    .all(projectId) as unknown as {
    key: string;
    plant_chapter: number;
    due_chapter: number | null;
    status: string;
    note: string | null;
  }[];

  return { project, volumes, chapters, settings, chars, gf, arcs, foreshadows };
}

const KIND_LABEL: Record<string, string> = {
  world_rule: "世界规则",
  power_system: "力量体系",
  geography: "地理",
  history: "历史",
  faction: "势力",
  taboo: "禁忌",
  item: "物品",
};

const ROLE_LABEL: Record<string, string> = {
  protagonist: "主角",
  deuteragonist: "重要配角",
  antagonist: "对手",
  supporting: "配角",
  minor: "龙套",
};

/** 全本 Markdown（给阅读 / 备份） */
export function exportMarkdown(projectId: string, db: Db = ensureMigrated()): { text: string; chapters: number } {
  const b = loadProjectBundle(projectId, db);
  const lines: string[] = [`# ${b.project.title}`, ""];

  const blurb = b.arcs.find((a) => a.kind === "blurb")?.summary;
  if (blurb) lines.push(blurb, "");
  lines.push(`> ${b.project.channel ?? ""} · ${b.project.genre ?? ""} ｜ ${b.chapters.length} 章`, "");

  for (const v of b.volumes) {
    lines.push(`## 第 ${v.idx} 卷 ${v.title}`, "");
    if (v.goal) lines.push(v.goal, "");
    for (const c of b.chapters.filter((c) => c.chapter_idx >= v.from_chapter && c.chapter_idx <= v.to_chapter)) {
      lines.push(`### 第 ${c.chapter_idx} 章 ${c.title}`, "", c.content.trim(), "");
    }
  }

  // 没有卷覆盖到的章节（未生成大纲时）
  const covered = new Set<number>();
  for (const v of b.volumes)
    for (const c of b.chapters)
      if (c.chapter_idx >= v.from_chapter && c.chapter_idx <= v.to_chapter) covered.add(c.chapter_idx);
  const orphan = b.chapters.filter((c) => !covered.has(c.chapter_idx));
  if (orphan.length) {
    for (const c of orphan) lines.push(`### 第 ${c.chapter_idx} 章 ${c.title}`, "", c.content.trim(), "");
  }

  const text = lines.join("\n");
  return { text, chapters: b.chapters.length };
}

/** 纯文本（给平台粘贴） */
export function exportTxt(projectId: string, db: Db = ensureMigrated()): { text: string; chapters: number } {
  const b = loadProjectBundle(projectId, db);
  const lines: string[] = [];
  for (const c of b.chapters) {
    lines.push(`第${c.chapter_idx}章 ${c.title}`, "", c.content.trim(), "", "");
  }
  return { text: lines.join("\n"), chapters: b.chapters.length };
}

/**
 * 技能兼容目录：导出后可以直接用 webnovel-write / novel-writing 两个技能接手续写。
 * 目录约定照抄技能里的说明，不要自创。
 */
export function exportSkillBundle(projectId: string, db: Db = ensureMigrated()): { dir: string; files: string[] } {
  const b = loadProjectBundle(projectId, db);
  const safeTitle = b.project.title.replace(/[\\/:*?"<>|]/g, "_");
  const dir = path.join(DATA_DIR, "exports", `${safeTitle}-bundle`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "设定"), { recursive: true });
  fs.mkdirSync(path.join(dir, "大纲"), { recursive: true });
  fs.mkdirSync(path.join(dir, "正文"), { recursive: true });
  fs.mkdirSync(path.join(dir, "追踪"), { recursive: true });

  const files: string[] = [];
  const write = (rel: string, content: string) => {
    const p = path.join(dir, rel);
    fs.writeFileSync(p, content, "utf8");
    // 对外统一用正斜杠，跨平台展示不别扭
    files.push(rel.split(path.sep).join("/"));
  };

  const world = b.settings.filter((s) => ["world_rule", "geography", "history", "taboo"].includes(s.kind));
  write(
    "设定/世界观.md",
    [
      `# 世界观 · ${b.project.title}`,
      "",
      "## 一句话世界",
      b.arcs.find((a) => a.kind === "logline")?.summary ?? "",
      "",
      "## 规则",
      ...world.filter((w) => w.kind === "world_rule").map((w, i) => `${i + 1}. ${w.title}：${w.summary}（限制：${w.constraint_text ?? "—"}）`),
      "",
      "## 地理",
      ...world.filter((w) => w.kind === "geography").map((w) => w.summary),
      "",
      "## 历史",
      ...world.filter((w) => w.kind === "history").map((w) => w.summary),
      "",
      "## 禁忌",
      ...world.filter((w) => w.kind === "taboo").map((w) => `- ${w.summary}`),
      "",
    ].join("\n"),
  );

  if (b.gf) {
    const r = JSON.parse(b.gf.rules_json) as Record<string, unknown>;
    write(
      "设定/金手指.md",
      [
        `# 金手指 · ${b.gf.name}`,
        "",
        b.gf.summary,
        "",
        `- 限制：${Array.isArray(r.limits) ? (r.limits as string[]).join("；") : "—"}`,
        `- 代价：${String(r.cost ?? "—")}`,
        `- 弱点：${String(r.weakness ?? "—")}`,
        `- 亮相章：第 ${String(r.revealChapter ?? 1)} 章`,
        "",
      ].join("\n"),
    );
  }

  write(
    "设定/人物卡.md",
    [
      `# 人物卡 · ${b.project.title}`,
      "",
      ...b.chars.map((c) => {
        const prof = JSON.parse(c.profile_json || "{}") as Record<string, unknown>;
        return [
          `## ${c.name}（${ROLE_LABEL[c.role] ?? c.role}）`,
          "",
          `- 身份：${String(prof.identity ?? "—")}`,
          `- 想要：${String(prof.want ?? "—")}`,
          `- 缺陷：${String(prof.flaw ?? "—")}`,
          `- 底线：${String(prof.bottomLine ?? "—")}`,
          `- 说话：${String(prof.voice ?? "—")}`,
          "",
        ].join("\n");
      }),
    ].join("\n"),
  );

  write(
    "大纲/卷纲.md",
    [
      `# 卷纲 · ${b.project.title}`,
      "",
      ...b.volumes.map((v) => {
        let climax = "";
        try {
          climax = (JSON.parse(v.climax_json ?? "{}") as { climax?: string }).climax ?? "";
        } catch {
          climax = "";
        }
        return [`## 第 ${v.idx} 卷 ${v.title}（${v.from_chapter}–${v.to_chapter} 章）`, "", `- 目标：${v.goal}`, `- 卷末高潮：${climax}`, ""].join("\n");
      }),
    ].join("\n"),
  );

  const outlines = db
    .prepare(`SELECT chapter_idx, goal, hook_type, hook_text FROM outline_chapter WHERE project_id = ? ORDER BY chapter_idx`)
    .all(projectId) as unknown as { chapter_idx: number; goal: string; hook_type: string | null; hook_text: string | null }[];
  write(
    "大纲/章纲.md",
    [
      `# 章纲 · ${b.project.title}`,
      "",
      "| 章 | 目标 | 断章 | 章末 |",
      "|---|---|---|---|",
      ...outlines.map((o) => `| ${o.chapter_idx} | ${o.goal} | ${o.hook_type ?? "—"} | ${(o.hook_text ?? "—").replace(/\|/g, "/")} |`),
      "",
    ].join("\n"),
  );

  for (const c of b.chapters) {
    const name = `第${String(c.chapter_idx).padStart(3, "0")}章-${(c.title || "未命名").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    write(path.join("正文", name), `# 第${c.chapter_idx}章 ${c.title}\n\n${c.content.trim()}\n`);
  }

  write(
    "追踪/追踪表.md",
    [
      `# 追踪表 · ${b.project.title}`,
      "",
      "## 伏笔",
      "",
      "| 伏笔 | 埋 | 收 | 状态 |",
      "|---|---|---|---|",
      ...b.foreshadows.map((f) => `| ${f.key} | ${f.plant_chapter} | ${f.due_chapter ?? "—"} | ${f.status} |`),
      "",
      "## 进度",
      "",
      `- 已写：${b.chapters.length} 章 / 目标 ${b.project.target_chapters} 章`,
      `- 总字数（汉字）：${b.chapters.reduce((s, c) => s + c.word_count, 0)}`,
      "",
    ].join("\n"),
  );

  return { dir, files };
}

export function runExport(projectId: string, format: ExportFormat, db: Db = ensureMigrated()): ExportResult {
  if (format === "skill-bundle") {
    const { dir, files } = exportSkillBundle(projectId, db);
    const b = loadProjectBundle(projectId, db);
    return { format, path: dir, files, chars: b.chapters.reduce((s, c) => s + c.word_count, 0), chapters: b.chapters.length };
  }
  const { text, chapters } = format === "txt" ? exportTxt(projectId, db) : exportMarkdown(projectId, db);
  const safeTitle = (getProject(projectId, db)?.title ?? "novel").replace(/[\\/:*?"<>|]/g, "_");
  const outDir = path.join(DATA_DIR, "exports");
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${safeTitle}.${format === "txt" ? "txt" : "md"}`);
  fs.writeFileSync(file, text, "utf8");
  return { format, path: file, chars: text.length, chapters };
}
