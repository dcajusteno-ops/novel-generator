import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("data/novel.db");
const proj = "01M7QPH32ACN44SJP7AY9M4VE6";
const row = db
  .prepare("SELECT value_json FROM app_config WHERE key = ?")
  .get(`audit_report:${proj}`);
const report = JSON.parse(row.value_json);
const issues = report.issues ?? [];
const byType = {};
for (const i of issues) byType[i.type] = (byType[i.type] ?? 0) + 1;
const structural = issues.filter(
  (i) => i.chapters.length > 3 || /结构|顺序|重复|倒叙|视角|支线|剧情逻辑/.test(i.type + (i.description ?? "").slice(0, 40)),
);
console.log("summary", report.summary, "total", issues.length, "structural", structural.length);
console.log("byType", byType);
for (const i of issues) {
  console.log(
    `${i.severity === "error" ? "E" : "W"} ${i.type} ch${i.chapters.join(",")} | ${i.description.slice(0, 80)}`,
  );
}
db.close();
