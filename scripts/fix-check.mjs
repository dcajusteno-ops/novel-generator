import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `novel-fix-${Date.now()}.db`);
process.env.NOVEL_DB = tmp;
process.env.NOVEL_LLM_BASE_URL = "http://127.0.0.1:3999/v1";
process.env.NOVEL_LLM_API_KEY = "test";
process.env.NOVEL_LLM_MODEL = "mock";

const driver = await import("../src/core/db/driver.ts");
const { migrate } = await import("../src/core/db/migrate.ts");
const db = driver.openDb();
migrate(db);

const now = Date.now();
const P = "PF";
db.prepare(
  `INSERT INTO project (id,title,status,phase,target_chapters,chapter_words,created_at,updated_at)
   VALUES (?, '定点修复测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, now, now);

const filler = "雨声落在青石板上，他把外袍拢了拢，沿着长廊一直走到尽头。".repeat(12);
const base1 = `第一章正文。${filler}他数了数，积分还剩一百。${filler}`;
const base2 = `第二章正文。${filler}关键句：安神铃还在她手里，别乱动。${filler}`;
for (const [idx, content] of [
  [1, base1],
  [2, base2],
]) {
  db.prepare(
    `INSERT INTO chapter (id,project_id,chapter_idx,title,content,word_count,status,current_version,created_at,updated_at)
     VALUES (?,?,?,?,?,?,'generated',1,?,?)`,
  ).run(`F${idx}`, P, idx, `第${idx}章`, content, 400, now, now);
}

const audit = await import("../src/core/audit/audit.ts");
const fix = await import("../src/core/audit/fix.ts");

function reportFor(issue) {
  return {
    version: 1,
    projectId: P,
    createdAt: now,
    range: { from: 1, to: 2 },
    stats: { chapters: 2, words: 900, outlines: 0, summaries: 0, failedChunks: 0, unverified: 0, rawLlm: 1 },
    summary: { errors: 1, warnings: 0, infos: 0 },
    issues: [issue],
    diff: { resolvedCount: 0, addedCount: 0, retained: 0, resolved: [], added: [] },
  };
}

function makeIssue(quote, chapters = [1]) {
  return {
    severity: "error",
    type: "数值矛盾",
    chapters,
    description: "积分在前后文写法不一致，需要统一",
    suggestion: "以最早明确值为基准统一",
    source: "llm",
    evidence: [{ chapter: chapters[0], quote }],
  };
}

let scenario = "ok";
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const system = JSON.parse(body).messages?.find((m) => m.role === "system")?.content ?? "";
    let payload;
    if (system.includes("最小定点替换")) {
      payload = JSON.stringify({
        patches:
          scenario === "ok"
            ? [{ chapter: 1, find: "积分还剩一百", replace: "积分还剩三百", reason: "统一为三百" }]
            : [{ chapter: 2, find: "安神铃还在她手里", replace: "安神铃已经碎了", reason: "统一为已碎" }],
        note: "",
      });
    } else if (system.includes("判断这条矛盾是否已经解决")) {
      payload =
        scenario === "ok"
          ? JSON.stringify({ resolved: true, note: "已统一为三百", newIssues: [] })
          : JSON.stringify({
              resolved: false,
              note: "补丁引入了新的物品矛盾",
              newIssues: [
                {
                  severity: "error",
                  type: "物品",
                  chapters: [2],
                  description: "安神铃刚被写成已碎，后文又说完好",
                  suggestion: "删掉已碎写法",
                  evidence: [{ chapter: 2, quote: "安神铃已经碎了" }],
                },
              ],
            });
    } else if (system.includes("两档摘要")) {
      payload = JSON.stringify({ l1: "主角确认积分", l2: "主角在长廊数积分，准备下一步行动。", mood: "紧张" });
    } else {
      payload = "{}";
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "x",
        choices: [{ index: 0, message: { role: "assistant", content: payload }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }),
    );
  });
});
await new Promise((r) => server.listen(3999, "127.0.0.1", r));

const ctx = { setProgress: () => {}, signal: new AbortController().signal };

// 场景一：成功修复
audit.saveAuditReport(P, reportFor(makeIssue("积分还剩一百")), db);
let result = await fix.fixAuditIssues(P, undefined, ctx, db);
console.log("ok:", JSON.stringify({ done: result.done, failed: result.failed, skipped: result.skipped, needs: result.needsRewrite }));
console.log("issues left:", result.report.issues.length, "content has 三百:", db.prepare(`SELECT content FROM chapter WHERE project_id=? AND chapter_idx=1`).get(P).content.includes("三百"));
console.log("versions:", db.prepare(`SELECT COUNT(*) n FROM chapter_version WHERE source='repair'`).get().n);

// 场景二：补丁引入新矛盾 → 回滚
scenario = "rollback";
const before2 = db.prepare(`SELECT content FROM chapter WHERE project_id=? AND chapter_idx=2`).get(P).content;
audit.saveAuditReport(P, reportFor(makeIssue("安神铃还在她手里", [2])), db);
result = await fix.fixAuditIssues(P, undefined, ctx, db);
const after2 = db.prepare(`SELECT content FROM chapter WHERE project_id=? AND chapter_idx=2`).get(P).content;
console.log("rollback:", JSON.stringify({ done: result.done, failed: result.failed, needs: result.needsRewrite }));
console.log("restored:", before2 === after2, "issues left:", result.report.issues.length);

server.close();
db.close();
fs.unlinkSync(tmp);
