#!/usr/bin/env node
/**
 * 供应商模型探针：告诉你这个账号/端点现在到底能用哪些模型。
 *   node scripts/probe-model.mjs           # 有 Key 就实测，没 Key 用状态码分类
 *   node scripts/probe-model.mjs --all     # 连嵌入/安全模型一起列
 *
 * 判定依据（NVIDIA NIM 实测得出）：
 *   200 → 真的能调
 *   401/403 → 模型存在，但 Key 无效或无权限（说明模型是活的）
 *   410 → 该模型已退役（Gone），必须换
 *   404 → 模型名不存在
 * 关键点：410/404 在鉴权之前就返回，所以**没有 Key 也能分辨模型死活**。
 */
import path from "node:path";

const cwd = process.cwd();
const { DatabaseSync } = await import("node:sqlite");
let cfg = null;
try {
  const db = new DatabaseSync(path.join(cwd, "data", "novel.db"));
  const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'llm'`).get();
  db.close();
  if (row) cfg = JSON.parse(row.value_json);
} catch {
  /* 没有库就用手动参数 */
}

const base = (process.env.BASE_URL ?? cfg?.baseUrl ?? "https://integrate.api.nvidia.com/v1").replace(/\/+$/, "");
const key = process.env.API_KEY ?? cfg?.apiKey ?? "";
const H = { "content-type": "application/json", authorization: `Bearer ${key || "probe-only"}` };

console.log(`端点：${base}`);
console.log(`Key：${key ? `${key.slice(0, 6)}…${key.slice(-4)}（${key.length} 字符）` : "无（仅能分类模型死活）"}`);
console.log(`当前配置模型：${cfg?.model ?? "—"}\n`);

const res = await fetch(`${base}/models`, { headers: H, signal: AbortSignal.timeout(30_000) });
if (!res.ok) {
  console.error(`GET /models → ${res.status} ${(await res.text()).slice(0, 200)}`);
  process.exit(1);
}
const ids = ((await res.json()).data ?? []).map((m) => m.id).filter(Boolean);
console.log(`GET /models → ${res.status}，共 ${ids.length} 个\n`);

const NOT_CHAT = /embed|rerank|safety|guard|jailbreak|pii|ocr|asr|parse|translate|content-safety|topic-control/i;
const showAll = process.argv.includes("--all");
const chatModels = ids.filter((i) => (showAll ? true : !NOT_CHAT.test(i)));

const MARK = {
  live: "\x1b[32m●\x1b[0m",
  dead: "\x1b[31m✕\x1b[0m",
  auth: "\x1b[33m●\x1b[0m",
  other: "\x1b[36m?\x1b[0m",
};

console.log(`=== 逐个探测 ${chatModels.length} 个模型 ===`);
for (const m of chatModels) {
  let status = 0;
  let detail = "";
  let hasContent = false;
  try {
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({ model: m, messages: [{ role: "user", content: "hi" }], max_tokens: 4 }),
      signal: AbortSignal.timeout(25_000),
    });
    status = r.status;
    const t = await r.text();
    try {
      const j = JSON.parse(t);
      // 200 不算数，必须真的带 content——网关抖动时会返回 200 + 空壳
      hasContent = typeof j.choices?.[0]?.message?.content === "string" && j.choices[0].message.content.length > 0;
      detail = (j.detail ?? j.message ?? j.error?.message ?? "").toString().slice(0, 60);
    } catch {
      detail = t.slice(0, 60);
    }
  } catch (e) {
    detail = e.message;
  }

  let kind;
  let label;
  if (status === 200 && hasContent) {
    kind = "live";
    label = "可用";
  } else if (status === 200) {
    kind = "other";
    label = "200 但无内容";
  } else if (status === 410 || status === 404) {
    kind = "dead";
    label = "已退役";
  } else if (status === 401 || status === 403) {
    kind = "auth";
    label = "存活(需有效Key)";
  } else {
    kind = "other";
    label = `HTTP ${status}`;
  }
  console.log(`${MARK[kind]} ${String(status).padEnd(4)} ${label.padEnd(16)} ${m}${detail ? `  \x1b[90m${detail}\x1b[0m` : ""}`);
}

console.log("\n结论：把「可用」或「存活(需有效Key)」的模型名填进设置页即可。410/404 的一律换掉。");
