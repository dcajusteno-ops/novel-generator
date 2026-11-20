#!/usr/bin/env node
/**
 * 完整走一遍「写正文」：生成 → 12 条门禁 → 摘要 → 去 AI 味 → 复检。
 *   node scripts/write-one.mjs <projectId> [chapterIdx]
 */
import path from "node:path";

const cwd = process.cwd();
const projectId = process.argv[2] ?? "01M7Q2M9M2GV1PP820Q3F5SY2X";
const chapterIdx = Number(process.argv[3] ?? 1);

const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { writeChapter } = await import("../src/core/chapters/write.ts");
const { summarizeChapter } = await import("../src/core/chapters/summary.ts");
const { deslopChapter } = await import("../src/core/chapters/deslop.ts");
const { computeMetrics } = await import("../src/core/quality/metrics.ts");

const db = ensureMigrated();
const t0 = Date.now();
let dots = 0;

console.log(`项目 ${projectId} · 第 ${chapterIdx} 章\n`);
try {
  const r = await writeChapter(
    {
      projectId,
      chapterIdx,
      onDelta: (_d, full) => {
        // 每 200 字打一个点，证明是真流式
        if (full.length - dots >= 200) {
          dots = full.length;
          process.stdout.write("·");
        }
      },
    },
    db,
  );
  console.log(`\n\n生成完成：${r.wordCount} 字 / ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`体检判定：${r.verdict}｜${r.summary}`);

  const failed = r.gates.filter((g) => g.status === "fail");
  if (failed.length) {
    console.log("\n未通过门禁：");
    for (const g of failed) console.log(`  ${g.level === "error" ? "✕" : "!"} ${g.name}：${g.value}（期望 ${g.expected}）${g.detail ? ` — ${g.detail}` : ""}`);
  } else {
    console.log("全部门禁通过或明确跳过");
  }

  const ch = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx);
  console.log("\n=== 正文开头 ===");
  console.log(ch.content.slice(0, 900));
  console.log("\n=== 正文结尾 ===");
  console.log(ch.content.slice(-300));

  const s = await summarizeChapter(projectId, chapterIdx, db).catch(() => null);
  if (s) console.log(`\n摘要 l1：${s.l1}`);

  const before = computeMetrics(ch.content);
  console.log(`\n去 AI 味前：AI味 ${before.aiTotal} / 句均 ${before.avgSentLen} / 对话 ${(before.dialogRatio * 100).toFixed(0)}%`);
  const d = await deslopChapter(projectId, chapterIdx, db).catch((e) => ({ changed: false, reason: e.message }));
  if (d.changed) {
    console.log(`去 AI 味后：AI味 ${d.after.aiTotal} / 句均 ${d.after.avgSentLen} / 对话 ${(d.after.dialogRatio * 100).toFixed(0)}%（${d.attempts} 轮）`);
  } else {
    console.log(`未改写：${d.reason ?? "指标已达标"}`);
  }
} catch (e) {
  console.log(`\n✖ 失败：${e.message}`);
  process.exitCode = 1;
}
