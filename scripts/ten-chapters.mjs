#!/usr/bin/env node
/**
 * 10 章完整链路验证：全书大纲(卷纲) → 章纲 → 连续 10 章正文。
 *   node scripts/ten-chapters.mjs <projectId> [start] [count]
 *   node scripts/ten-chapters.mjs <id> --outline      # 只跑卷纲
 *   node scripts/ten-chapters.mjs <id> --outlines     # 卷纲 + 章纲
 *   node scripts/ten-chapters.mjs <id> --write        # 只写正文
 */
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const args = process.argv.slice(2);
const projectId = args[0] ?? "01M7Q467TXHHSQDEY1413A71KZ";
const start = Number(args.find((a) => /^\d+$/.test(a)) ?? 2);
const count = Number(args.find((a, i) => i > 0 && /^\d+$/.test(a) && a !== String(start)) ?? 10);
const only = args.includes("--write")
  ? "write"
  : args.includes("--outline")
    ? "outline"
    : args.includes("--outlines")
      ? "outlines"
      : "all";
const reportPath = args.find((a) => a.startsWith("--report="))?.slice("--report=".length) ?? "data/ten-chapters-report.json";

const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { getProject } = await import("../src/core/db/repos/project.ts");
const { generateOutline, getOutline } = await import("../src/core/outline/generate.ts");
const { generateChapterOutlines, getChapterOutlines } = await import("../src/core/outline/chapters.ts");
const { writeChapter } = await import("../src/core/chapters/write.ts");
const { summarizeChapter } = await import("../src/core/chapters/summary.ts");
const { computeMetrics } = await import("../src/core/quality/metrics.ts");

const db = ensureMigrated();
const project = getProject(projectId, db);
if (!project) throw new Error("项目不存在");
console.log(`项目：${project.title} · 目标 ${project.target_chapters} 章\n`);
console.log(`章节范围：第 ${start}–${start + count - 1} 章\n`);

const report = { projectId, outline: null, chapterOutlines: null, chapters: [], errors: [] };

if (only === "outline" || only === "outlines" || only === "all") {
  process.stdout.write("=== 全书大纲（卷纲）… ");
  try {
    const t0 = Date.now();
    const r = await generateOutline(projectId, db);
    report.outline = r.state;
    console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
    console.log(`  卷数 ${r.state.volumes.length}，伏笔 ${r.state.foreshadows.length}，校验提示 ${r.issues.length}`);
    for (const v of r.state.volumes) console.log(`  第${v.idx}卷《${v.title}》${v.fromChapter}–${v.toChapter}章：${v.goal.slice(0, 30)}`);
    for (const i of r.issues) console.log(`  ${i.level === "error" ? "✗" : "!"} ${i.message}`);
  } catch (e) {
    console.log("失败 ===");
    report.errors.push(`outline: ${e.message}`);
    console.log(`  ✗ ${e.message}`);
  }
}

if (only === "outlines" || only === "all") {
  process.stdout.write("=== 章纲（批量 10 章）… ");
  try {
    const t0 = Date.now();
    const r = await generateChapterOutlines(projectId, { from: Math.max(4, start), to: Math.max(4, start + count - 1) }, db);
    report.chapterOutlines = r;
    console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
    console.log(`  生成 ${r.generated} 章，校验提示 ${r.issues.length}`);
    for (const i of r.issues.slice(0, 8)) console.log(`  ${i.level === "error" ? "✗" : "!"} 第${i.chapterIdx}章 ${i.message}`);
    const st = getChapterOutlines(projectId, db);
    console.log(`  当前章纲总数：${st.planned}/${st.total}`);
  } catch (e) {
    console.log("失败 ===");
    report.errors.push(`chapter-outlines: ${e.message}`);
    console.log(`  ✗ ${e.message}`);
  }
}

if (only === "write" || only === "all") {
  console.log("\n=== 连续写正文 ===");
  for (let i = 0; i < count; i++) {
    const idx = start + i;
    const t0 = Date.now();
    let dots = 0;
    try {
      const r = await writeChapter(
        { projectId, chapterIdx: idx, onDelta: (_d, full) => {
          if (full.length - dots >= 500) { dots = full.length; process.stdout.write("·"); }
        } },
        db,
      );
      const s = await summarizeChapter(projectId, idx, db).catch(() => null);
      const ch = db.prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`).get(projectId, idx);
      const m = computeMetrics(ch.content);
      const failed = r.gates.filter((g) => g.status === "fail" && g.level === "error").map((g) => g.name);
      const ver = db
        .prepare(`SELECT created_at FROM chapter_version WHERE chapter_id = ? AND source = 'gen' ORDER BY version DESC LIMIT 1`)
        .get(r.chapterId);
      report.chapters.push({
        idx,
        cjk: r.wordCount,
        verdict: r.verdict,
        ai: m.aiTotal,
        dialog: m.dialogRatio,
        dialogChar: m.dialogCharRatio,
        avgSentLen: m.avgSentLen,
        failed,
        secs: (Date.now() - t0) / 1000,
        generatedAt: ver?.created_at ?? Date.now(),
      });
      console.log(
        `\n  第${idx}章 ${r.wordCount}字 ${((Date.now() - t0) / 1000).toFixed(1)}s | ${r.verdict} | 对话${(m.dialogRatio * 100).toFixed(0)}% | AI味${m.aiTotal} | ${failed.length ? "未过:" + failed.join(",") : "硬门禁全过"}${s ? " | " + s.l1.slice(0, 24) : ""}`,
      );
    } catch (e) {
      console.log(`\n  ✗ 第${idx}章失败：${e.message}`);
      report.errors.push(`ch${idx}: ${e.message}`);
      // 一章失败不中断后面的章节
    }
  }

  console.log("\n=== 汇总 ===");
  const cs = report.chapters;
  if (cs.length) {
    const total = cs.reduce((s, c) => s + c.cjk, 0);
    const avg = Math.round(total / cs.length);
    const pass = cs.filter((c) => c.failed.length === 0).length;
    console.log(`章节 ${cs.length} 章，总字数 ${total}，平均 ${avg} 字`);
    console.log(`硬门禁全过 ${pass}/${cs.length}；判定 ${cs.filter((c) => c.verdict === "pass").length} pass / ${cs.filter((c) => c.verdict === "warn").length} warn / ${cs.filter((c) => c.verdict === "fail").length} fail`);
    console.log(`平均对话占比 ${(cs.reduce((s, c) => s + c.dialog, 0) / cs.length * 100).toFixed(0)}%，平均 AI 味 ${(cs.reduce((s, c) => s + c.ai, 0) / cs.length).toFixed(1)}`);
  }
  if (report.errors.length) {
    console.log(`\n错误 ${report.errors.length} 条：`);
    for (const e of report.errors) console.log(`  ${e}`);
  }
}

fs.writeFileSync(path.join(cwd, reportPath), JSON.stringify(report, null, 2), "utf8");
console.log(`\n报告：${reportPath}`);
