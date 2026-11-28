import { z } from "zod";
import { ensureMigrated } from "../core/db/migrate.ts";
import { listProjects, getProject, createProject } from "../core/db/repos/project.ts";
import { ensureBrief, patchBrief, confirmBrief, toBriefData } from "../core/db/repos/brief.ts";
import { computeStages } from "../core/stages/state.ts";
import { DB_PATH } from "../core/config/paths.ts";
import { computeMetrics } from "../core/quality/metrics.ts";
import { evaluateGates, judge } from "../core/quality/gates.ts";
import { buildGateContext } from "../core/quality/context.ts";
import { writeChapter } from "../core/chapters/write.ts";
import { scrubBrokenChars } from "../core/chapters/sanitize.ts";
import { summarizeChapter } from "../core/chapters/summary.ts";
import { deslopChapter } from "../core/chapters/deslop.ts";
import { generatePlan, confirmPlan, getPlan } from "../core/opening/plan.ts";
import { extractCanon } from "../core/opening/extractCanon.ts";
import { generateOutline, generateVolumeOutline } from "../core/outline/generate.ts";
import { generateChapterOutlines } from "../core/outline/chapters.ts";
import { generateOverview } from "../core/overview/generate.ts";
import { commitOverview } from "../core/overview/commit.ts";
import { runExport, type ExportFormat } from "../core/export/index.ts";
import { createEntry, findEntryByTerm, searchKnowledge, updateEntry } from "../core/knowledge/knowledge.ts";
import { createCraftDoc, searchCraftDocs } from "../core/craft/store.ts";
import { renderCraftBlock } from "../core/craft/retrieval.ts";
import { now, ulid } from "../core/util/id.ts";

export const VERSION = "0.5.0";

/** 工具返回值统一形状：给客户端一段可读文本 + 一份结构化数据 */
export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function err(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code, message, ...extra } }, null, 2) }],
  };
}

export const STAGE_SCHEMA = z.enum([
  "overview",
  "overview.commit",
  "opening.plan",
  "opening.canon",
  "outline",
  "volume",
  "chapter.outline",
  "chapter",
  "chapter.deslop",
]);

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  input: Record<string, z.ZodTypeAny>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

/** 8 个核心工具：外部 agent 拿这几个就能跑完整流程 */
export const TOOLS: ToolDef[] = [
  {
    name: "novel_ping",
    title: "自检",
    description: "确认服务活着、数据库在哪、有几个项目。装好后第一个调它。",
    input: {},
    handler: async () => {
      const db = ensureMigrated();
      const c = db.prepare(`SELECT count(*) AS c FROM project`).get() as unknown as { c: number };
      const cfg = db.prepare(`SELECT count(*) AS c FROM app_config WHERE key = 'llm'`).get() as unknown as { c: number };
      return ok({
        ok: true,
        version: VERSION,
        dbPath: DB_PATH,
        projects: c.c,
        modelConfigured: cfg.c > 0,
        hint: cfg.c > 0 ? undefined : "模型还没配置，生成类工具会失败。请在 Web 界面的「设置」里填 Base URL / Key",
      });
    },
  },
  {
    name: "novel_create_project",
    title: "新建项目（含立项）",
    description:
      "一次性建项目并填完 6 步立项、直接确认。没有这个工具，外部 agent 无法从零开始——生成类工具都假设项目已存在。",
    input: {
      title: z.string().min(1).max(30),
      channel: z.enum(["男频", "女频"]),
      genre: z.string().min(1).max(10),
      subGenre: z.string().max(10).optional(),
      targetChapters: z.number().int().min(5).max(500).optional(),
      chapterWords: z.number().int().min(1200).max(5000).optional(),
      commercialIntensity: z.enum(["strong", "standard", "soft"]).optional(),
      tone: z.enum(["terse", "lush", "suspense", "hot"]).optional(),
      premise: z.string().max(400).optional().describe("一句话故事 / 你想写什么，原话即可"),
      protagonist: z
        .object({
          archetype: z.string().max(20).optional(),
          flaw: z.string().max(60).optional(),
          want: z.string().max(60).optional(),
          bottomLine: z.string().max(60).optional(),
        })
        .optional(),
      goldenFinger: z
        .object({ type: z.string().max(20), name: z.string().max(30).optional() })
        .optional(),
      hooks: z.array(z.string().max(20)).max(6).optional(),
      mustHave: z.array(z.string().max(20)).max(10).optional(),
      avoid: z.array(z.string().max(20)).max(10).optional(),
    },
    handler: async (a) => {
      try {
        const project = createProject({
          title: String(a.title),
          channel: String(a.channel),
          genre: String(a.genre),
          subGenre: a.subGenre ? String(a.subGenre) : undefined,
          targetChapters: a.targetChapters ? Number(a.targetChapters) : undefined,
          chapterWords: a.chapterWords ? Number(a.chapterWords) : undefined,
        });
        ensureBrief(project.id);
        const brief = patchBrief(project.id, {
          step: 6,
          channel: String(a.channel),
          genre: String(a.genre),
          subGenre: a.subGenre ?? "",
          tone: a.tone ?? "terse",
          scale: "serial",
          targetChapters: a.targetChapters ?? 60,
          chapterWords: a.chapterWords ?? 2300,
          commercialIntensity: a.commercialIntensity ?? "strong",
          protagonistSeed: a.protagonist ?? {},
          gfPreference: a.goldenFinger ?? {},
          hookPreference: a.hooks ?? [],
          mustHave: a.mustHave ?? [],
          avoid: a.avoid ?? [],
          freeText: a.premise ?? "",
        });
        const data = toBriefData(brief);

        // 缺必填项就不硬确认，如实告诉 agent 还差什么
        const missing: string[] = [];
        if (!data.channel) missing.push("channel");
        if (!data.genre) missing.push("genre");
        if (!data.protagonistSeed?.archetype) missing.push("protagonist.archetype");
        if (!data.gfPreference?.type) missing.push("goldenFinger.type");
        if (data.hookPreference.length === 0) missing.push("hooks");

        if (missing.length) {
          return ok({ ok: true, projectId: project.id, confirmed: false, missing, hint: "补齐这些再调一次，或继续调用时补" });
        }
        confirmBrief(project.id);
        return ok({ ok: true, projectId: project.id, confirmed: true, title: project.title, next: "novel_generate_stage { stage: 'overview' }" });
      } catch (e) {
        return err("CREATE_FAILED", (e as Error).message);
      }
    },
  },
  {
    name: "novel_list_projects",
    title: "项目列表",
    description: "列出所有作品及各自的阶段完成度。",
    input: {},
    handler: async () => {
      const rows = listProjects();
      const items = rows.map((p) => {
        const stages = computeStages(p.id);
        return {
          id: p.id,
          title: p.title,
          channel: p.channel,
          genre: p.genre,
          phase: p.phase,
          targetChapters: p.target_chapters,
          done: stages.filter((s) => s.status === "done").length,
          total: stages.length,
          next: stages.find((s) => s.status === "needs_review")?.label ?? stages.find((s) => s.status === "ready")?.label ?? null,
        };
      });
      return ok({ ok: true, count: items.length, items });
    },
  },
  {
    name: "novel_generate_stage",
    title: "执行一个阶段",
    description:
      "通用执行入口。stage 取 overview / overview.commit / opening.plan / opening.canon / outline / volume / chapter.outline / chapter / chapter.deslop。outline=全书大纲，volume=单卷卷纲。依赖未满足时会返回 GATE_BLOCKED，带 blockedBy 说明；传 gateOverride=true 可强制降级执行（会记审计）。",
    input: {
      projectId: z.string(),
      stage: STAGE_SCHEMA,
      chapterIdx: z.number().int().min(1).optional().describe("stage=chapter / chapter.deslop 时必填"),
      volumeIdx: z.number().int().min(1).optional().describe("stage=volume 时必填，表示第几卷"),
      from: z.number().int().min(1).optional().describe("stage=chapter.outline 的起章"),
      to: z.number().int().min(1).optional().describe("stage=chapter.outline 的止章"),
      gateOverride: z.boolean().optional(),
    },
    handler: async (a) => {
      const projectId = String(a.projectId);
      const stage = String(a.stage);
      const project = getProject(projectId);
      if (!project) return err("NOT_FOUND", "项目不存在");

      const info = computeStages(projectId).find((s) => s.id === stage);
      if (info?.status === "locked" && !a.gateOverride) {
        return err("GATE_BLOCKED", `「${info.label}」的前置还没完成`, {
          blockedBy: info.blockedBy ?? [],
          hint: "补齐前置，或传 gateOverride: true 强制降级执行",
        });
      }

      const db = ensureMigrated();
      const t = now();
      const taskId = ulid();
      db.prepare(
        `INSERT INTO generation_task (id, project_id, stage, scope_key, status, locked_by, created_at, updated_at, heartbeat_at)
         VALUES (?, ?, ?, '', 'running', ?, ?, ?, ?)`,
      ).run(taskId, projectId, stage, `mcp:${process.pid}`, t, t, t);

      try {
        let result: unknown;
        switch (stage) {
          case "overview":
            result = await generateOverview(projectId, {});
            break;
          case "overview.commit":
            result = commitOverview(projectId);
            break;
          case "opening.plan":
            result = await generatePlan(projectId);
            break;
          case "opening.canon": {
            const idx = a.from ? [Number(a.from)] : [1, 2, 3];
            result = await extractCanon(projectId, idx);
            break;
          }
          case "outline":
            result = await generateOutline(projectId);
            break;
          case "volume": {
            if (!a.volumeIdx) return err("INVALID", "stage=volume 需要 volumeIdx");
            result = await generateVolumeOutline(projectId, Number(a.volumeIdx));
            break;
          }
          case "chapter.outline": {
            const from = Number(a.from ?? 4);
            const to = Number(a.to ?? Math.min(from + 9, project.target_chapters));
            result = await generateChapterOutlines(projectId, { from, to });
            break;
          }
          case "chapter": {
            if (!a.chapterIdx) return err("INVALID", "stage=chapter 需要 chapterIdx");
            const r = await writeChapter({ projectId, chapterIdx: Number(a.chapterIdx) });
            await summarizeChapter(projectId, Number(a.chapterIdx)).catch(() => null);
            result = r;
            break;
          }
          case "chapter.deslop": {
            if (!a.chapterIdx) return err("INVALID", "stage=chapter.deslop 需要 chapterIdx");
            result = await deslopChapter(projectId, Number(a.chapterIdx));
            break;
          }
          default:
            return err("UNKNOWN_STAGE", `不支持的 stage：${stage}`);
        }

        db.prepare(`UPDATE generation_task SET status = 'done', updated_at = ?, result_json = ? WHERE id = ?`).run(
          now(),
          JSON.stringify({ ok: true }),
          taskId,
        );
        return ok({ ok: true, stage, degraded: Boolean(a.gateOverride && info?.status === "locked"), result });
      } catch (e) {
        const msg = (e as Error).message;
        db.prepare(`UPDATE generation_task SET status = 'failed', updated_at = ?, error_json = ? WHERE id = ?`).run(
          now(),
          JSON.stringify({ message: msg }),
          taskId,
        );
        return err("STAGE_FAILED", msg);
      }
    },
  },
  {
    name: "novel_get_chapter",
    title: "读一章",
    description: "读正文，附带章纲、摘要与最近一次体检结果。",
    input: { projectId: z.string(), chapterIdx: z.number().int().min(1) },
    handler: async (a) => {
      const db = ensureMigrated();
      const projectId = String(a.projectId);
      const idx = Number(a.chapterIdx);
      const ch = db
        .prepare(`SELECT id, title, content, word_count, status, current_version FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
        .get(projectId, idx) as unknown as
        | { id: string; title: string; content: string; word_count: number; status: string; current_version: number }
        | undefined;
      const oc = db
        .prepare(`SELECT goal, hook_type, hook_text, must_hit_json, cast_json FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`)
        .get(projectId, idx) as unknown as
        | { goal: string; hook_type: string | null; hook_text: string | null; must_hit_json: string; cast_json: string | null }
        | undefined;
      const summary = ch
        ? (db.prepare(`SELECT l1, l2, mood FROM chapter_summary WHERE chapter_id = ?`).get(ch.id) as unknown as
            | { l1: string; l2: string; mood: string }
            | undefined)
        : undefined;
      const quality = ch
        ? (db
            .prepare(`SELECT verdict, metrics_json FROM chapter_quality WHERE chapter_id = ? ORDER BY created_at DESC LIMIT 1`)
            .get(ch.id) as unknown as { verdict: string; metrics_json: string } | undefined)
        : undefined;

      if (!ch && !oc) return err("NOT_FOUND", `第 ${idx} 章既没有正文也没有章纲`);
      return ok({
        ok: true,
        chapter: ch ?? null,
        outline: oc
          ? {
              goal: oc.goal,
              hookType: oc.hook_type,
              hookText: oc.hook_text,
              mustHit: safeArr(oc.must_hit_json),
              cast: safeArr(oc.cast_json),
            }
          : null,
        summary: summary ?? null,
        quality: quality ? { verdict: quality.verdict, metrics: JSON.parse(quality.metrics_json) } : null,
      });
    },
  },
  {
    name: "novel_update_chapter",
    title: "写/改一章",
    description: "写入正文。永远新增版本，不覆盖历史；同时把章纲标记为需要重新同步。",
    input: {
      projectId: z.string(),
      chapterIdx: z.number().int().min(1),
      content: z.string().min(1),
    },
    handler: async (a) => {
      const db = ensureMigrated();
      const projectId = String(a.projectId);
      const idx = Number(a.chapterIdx);
      // 外部写入的正文只清 U+FFFD 这类不可读字符，不去重、不重排
      const content = scrubBrokenChars(String(a.content)).trim();

      let ch = db
        .prepare(`SELECT id, current_version FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
        .get(projectId, idx) as unknown as { id: string; current_version: number } | undefined;
      let created = false;
      const t = now();
      if (!ch) {
        const newId = ulid();
        db.prepare(
          `INSERT INTO chapter (id, project_id, chapter_idx, title, content, word_count, status, source, current_version, created_at, updated_at)
           VALUES (?, ?, ?, '', '', 0, 'draft', 'manual', 1, ?, ?)`,
        ).run(newId, projectId, idx, t, t);
        ch = { id: newId, current_version: 1 };
        created = true;
      }
      const { countCjk } = await import("../core/quality/metrics.ts");
      const cjk = countCjk(content);
      const version = created ? 1 : ch.current_version + 1;
      db.prepare(
        `UPDATE chapter SET content = ?, word_count = ?, current_version = ?, status = 'needs_review', updated_at = ? WHERE id = ?`,
      ).run(content, cjk, version, t, ch.id);
      db.prepare(
        `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, 'manual', 'MCP 写入', ?)`,
      ).run(ulid(), ch.id, version, content, cjk, t);
      db.prepare(`UPDATE outline_chapter SET status = 'needs_resync', updated_at = ? WHERE project_id = ? AND chapter_idx = ?`).run(
        t,
        projectId,
        idx,
      );
      return ok({ ok: true, chapterIdx: idx, version, wordCount: cjk });
    },
  },
  {
    name: "novel_check_chapter",
    title: "体检（零成本）",
    description:
      "跑 12 条硬门禁，纯规则、不调模型、不花钱。可以直接传 text，也可以传 projectId+chapterIdx 读库里的正文。",
    input: {
      text: z.string().optional(),
      projectId: z.string().optional(),
      chapterIdx: z.number().int().min(1).optional(),
    },
    handler: async (a) => {
      const db = ensureMigrated();
      let text = a.text ? String(a.text) : "";
      if (!text) {
        if (!a.projectId || !a.chapterIdx) return err("INVALID", "要么传 text，要么传 projectId + chapterIdx");
        const ch = db
          .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
          .get(String(a.projectId), Number(a.chapterIdx)) as unknown as { content: string } | undefined;
        if (!ch?.content) return err("NOT_FOUND", "这一章还没有正文");
        text = ch.content;
      }
      const metrics = computeMetrics(text);
      const ctx =
        a.projectId && a.chapterIdx
          ? buildGateContext(String(a.projectId), Number(a.chapterIdx), undefined, { text })
          : { intensity: "strong" as const };
      const results = evaluateGates(metrics, ctx);
      const v = judge(results);
      return ok({
        ok: true,
        verdict: v.verdict,
        summary: `${metrics.cjk} 字 · 对话 ${(metrics.dialogRatio * 100).toFixed(0)}% · 句均 ${metrics.avgSentLen} · AI味 ${metrics.aiTotal}`,
        metrics: {
          cjk: metrics.cjk,
          platformChars: metrics.platformChars,
          paraCount: metrics.paraCount,
          dialogRatio: Number(metrics.dialogRatio.toFixed(3)),
          avgSentLen: metrics.avgSentLen,
          maxSentLen: metrics.maxSentLen,
          aiTotal: metrics.aiTotal,
          aiHits: metrics.aiHits.slice(0, 10),
          explainHard: metrics.explainHard,
          longParagraphs: metrics.longParagraphs,
          tailSignals: metrics.tailSignals,
        },
        gates: results,
      });
    },
  },
  {
    name: "novel_deslop",
    title: "去 AI 味",
    description:
      "按四遍流程改写一章，改完必须三项指标同时改善才落库（AI味↓ / 句长↓ / 对话比↑，字数变化 ≤15%）。返回前后对比。",
    input: { projectId: z.string(), chapterIdx: z.number().int().min(1), force: z.boolean().optional() },
    handler: async (a) => {
      try {
        const r = await deslopChapter(String(a.projectId), Number(a.chapterIdx), undefined, { force: Boolean(a.force) });
        return ok({ ok: true, ...r });
      } catch (e) {
        return err("DESLOP_FAILED", (e as Error).message);
      }
    },
  },
  {
    name: "novel_export",
    title: "导出",
    description: "format=md（全本 Markdown）/ txt（纯文本）/ skill-bundle（技能兼容目录，导出后可直接用 webnovel-write 接手续写）。",
    input: {
      projectId: z.string(),
      format: z.enum(["md", "txt", "skill-bundle"]).default("md"),
    },
    handler: async (a) => {
      try {
        const r = runExport(String(a.projectId), String(a.format) as ExportFormat);
        return ok({ ok: true, ...r });
      } catch (e) {
        return err("EXPORT_FAILED", (e as Error).message);
      }
    },
  },
  {
    name: "novel_kb_search",
    title: "查本书知识库",
    description: "按关键词搜这本书的词条（人物/地点/势力/物品/力量体系/术语/事件/规则），返回摘要与引用章节。",
    input: {
      projectId: z.string(),
      query: z.string(),
      kind: z.enum(["character", "location", "faction", "item", "power", "term", "event", "rule", "other"]).optional(),
      limit: z.number().int().min(1).max(50).default(10),
    },
    handler: async (a) => {
      try {
        const db = ensureMigrated();
        const rows = searchKnowledge(String(a.projectId), String(a.query), db, Number(a.limit ?? 10));
        const kind = a.kind ? String(a.kind) : "";
        const entries = (kind ? rows.filter((e) => e.kind === kind) : rows).map((e) => ({
          id: e.id,
          kind: e.kind,
          name: e.name,
          aliases: e.aliases,
          status: e.status,
          importance: e.importance,
          summary: e.summary,
          firstChapter: e.firstChapter,
        }));
        return ok({ ok: true, count: entries.length, entries });
      } catch (e) {
        return err("KB_SEARCH_FAILED", (e as Error).message);
      }
    },
  },
  {
    name: "novel_kb_upsert",
    title: "写本书词条",
    description: "新建或更新一个词条：同名（或同别名）已存在则更新，不会造重复。写正文前把人物/设定先落库。",
    input: {
      projectId: z.string(),
      kind: z.enum(["character", "location", "faction", "item", "power", "term", "event", "rule", "other"]),
      name: z.string(),
      aliases: z.array(z.string()).optional(),
      summary: z.string().optional(),
      detail: z.string().optional(),
      tags: z.array(z.string()).optional(),
      status: z.enum(["canon", "draft", "archived"]).optional(),
      importance: z.number().int().min(1).max(5).optional(),
    },
    handler: async (a) => {
      try {
        const db = ensureMigrated();
        const projectId = String(a.projectId);
        const name = String(a.name).trim();
        const input = {
          kind: String(a.kind) as Parameters<typeof createEntry>[1]["kind"],
          name,
          aliases: Array.isArray(a.aliases) ? (a.aliases as string[]) : undefined,
          summary: typeof a.summary === "string" ? a.summary : undefined,
          detail: typeof a.detail === "string" ? a.detail : undefined,
          tags: Array.isArray(a.tags) ? (a.tags as string[]) : undefined,
          status: a.status ? (String(a.status) as "canon" | "draft" | "archived") : undefined,
          importance: a.importance === undefined ? undefined : Number(a.importance),
        };
        const hit = findEntryByTerm(projectId, name, db)[0];
        if (hit) {
          const r = updateEntry(projectId, hit.id, input, db);
          return ok({ ok: true, action: "updated", entry: r.entry, warnings: r.warnings });
        }
        const r = createEntry(projectId, input, db);
        return ok({ ok: true, action: "created", entry: r.entry, warnings: r.warnings });
      } catch (e) {
        return err("KB_UPSERT_FAILED", (e as Error).message);
      }
    },
  },
  {
    name: "novel_craft_search",
    title: "查写作知识库",
    description: "跨书通用的写作知识库检索：方法论、拆书案例、素材、设定资产、题材模板。可按阶段/频道/题材过滤，返回命中的条目与可直接注入 prompt 的参考段。",
    input: {
      query: z.string(),
      stage: z.string().optional(),
      channel: z.enum(["", "男频", "女频"]).optional(),
      genre: z.string().optional(),
      limit: z.number().int().min(1).max(20).default(5),
    },
    handler: async (a) => {
      try {
        const db = ensureMigrated();
        const hits = searchCraftDocs(db, String(a.query), Number(a.limit ?? 5) * 3);
        const channel = a.channel === undefined ? "" : String(a.channel);
        const genre = a.genre ? String(a.genre) : "";
        const docs = hits.slice(0, Number(a.limit ?? 5)).map((h) => ({
          id: h.id,
          kind: h.kind,
          title: h.title,
          stage: h.stage,
          summary: h.summary,
          score: h.score,
        }));
        const block = a.stage
          ? await renderCraftBlock(db, {
              stage: String(a.stage),
              channel,
              genre,
              focus: String(a.query),
              maxChars: 700,
              limit: Number(a.limit ?? 5),
              touch: false,
            })
          : "";
        return ok({ ok: true, count: docs.length, docs, block });
      } catch (e) {
        return err("CRAFT_SEARCH_FAILED", (e as Error).message);
      }
    },
  },
  {
    name: "novel_craft_add",
    title: "写写作知识库",
    description: "往全局写作知识库写一条：方法论/拆书案例/素材片段/设定资产/题材模板。标题+类型相同会合并更新。",
    input: {
      kind: z.enum(["methodology", "case", "fragment", "asset", "template"]).default("methodology"),
      title: z.string(),
      summary: z.string().optional(),
      body: z.string().optional(),
      stage: z.string().optional(),
      channel: z.enum(["", "男频", "女频"]).optional(),
      genre: z.string().optional(),
      tags: z.array(z.string()).optional(),
      importance: z.number().int().min(1).max(5).optional(),
    },
    handler: async (a) => {
      try {
        const db = ensureMigrated();
        const r = createCraftDoc(db, {
          kind: String(a.kind) as Parameters<typeof createCraftDoc>[1]["kind"],
          title: String(a.title),
          summary: typeof a.summary === "string" ? a.summary : "",
          body: typeof a.body === "string" ? a.body : "",
          stage: a.stage ? String(a.stage) : "any",
          channel: a.channel === undefined ? "" : String(a.channel),
          genre: a.genre ? String(a.genre) : "",
          tags: Array.isArray(a.tags) ? (a.tags as string[]) : [],
          importance: a.importance === undefined ? 3 : Number(a.importance),
          source: "manual",
        });
        return ok({ ok: true, doc: r.doc, warning: r.warning });
      } catch (e) {
        return err("CRAFT_ADD_FAILED", (e as Error).message);
      }
    },
  },
];

function safeArr(s: string | null): unknown[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
