import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";

const db = new DatabaseSync("data/novel.db");
const proj = "01M7QPH32ACN44SJP7AY9M4VE6";
const title = db.prepare("SELECT title FROM project WHERE id = ?").get(proj).title;
const report = JSON.parse(
  db.prepare("SELECT value_json FROM app_config WHERE key = ?").get(`audit_report:${proj}`).value_json,
);
const issues = [...(report.issues ?? [])].sort(
  (a, b) => a.chapters[0] - b.chapters[0] || a.type.localeCompare(b.type),
);
const byType = {};
for (const i of issues) byType[i.type] = (byType[i.type] ?? 0) + 1;

const lines = [];
lines.push(`# 《${title}》修复记录与人工待办`);
lines.push("");
lines.push(`生成时间：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`);
lines.push("");
lines.push("## 已完成的自动修复");
lines.push("");
lines.push("- 伏笔同步：6 条登记伏笔按章纲回收记录回填，清除 5 条「到期未回收」误报。");
lines.push("- 状态卡：120 章全部抽取（数值/物品/阶位/位置），新章生成与修复都会以它为基线。");
lines.push("- 定点修复：两轮共 30 余条跨章矛盾通过「最小替换 + 复检」落库，未通过复检的补丁全部回滚。");
lines.push("- 数值台账：抽取到 688 条事件，但滚算结果会把余额改成负数，已整批回滚（82 章），并加入负数/漏抽保护，默认只报告不改正文。");
lines.push("");
lines.push("## 当前状态");
lines.push("");
lines.push(`- 全书 ${report.stats?.chapters ?? 120} 章、${report.stats?.words ?? 0} 字；`);
lines.push("- 状态卡 120 章；正文版本历史完整（每次修改都有 chapter_version 可回滚）。");
lines.push(`- 全书检测：${report.summary.errors} error / ${report.summary.warnings} warn（同一文本重跑会有 ±10 条左右的波动）。`);
lines.push("- 类型分布：" + Object.entries(byType).map(([k, v]) => `${k} ${v}`).join("、"));
lines.push("");
lines.push("## 人工待办（按章节顺序）");
lines.push("");
lines.push("这些都是需要作者判断的剧情/数值冲突：工具能定位，但不能替你决定哪一侧是对的。");
lines.push("建议逐条在「检测」页点开对照证据原句，再决定改前一章还是后一章。");
lines.push("");
for (const i of issues) {
  const sev = i.severity === "error" ? "错误" : "警告";
  lines.push(`- [${sev}·${i.type}] 第${i.chapters.join("、")}章：${(i.description ?? "").trim()}`);
  if (i.suggestion) lines.push(`  - 建议：${i.suggestion}`);
}
lines.push("");
writeFileSync("docs/repair-residual.md", lines.join("\n"), "utf8");
console.log(`wrote docs/repair-residual.md, ${issues.length} issues`);
db.close();
