#!/usr/bin/env node
/**
 * M0 环境门禁：一条命令验证整个技术底座是否成立。
 *   node scripts/verify-env.mjs
 *
 * 检的是「如果这里挂了，后面全要返工」的东西：
 *   1. Node 版本是否够（需要 22.18+ 才能原生跑 .ts）
 *   2. node:sqlite 是否可用、SQLite 版本
 *   3. FTS5 是否可用、unicode61 对中文是否真的失效、bigram 是否能救回来
 *   4. 全量 schema 能否建起来、迁移是否幂等、外键/触发器是否生效
 *   5. Next 是否装好
 */
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
let failed = 0;
const pass = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const fail = (m, e) => {
  failed++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${m}${e ? ` — ${e}` : ""}`);
};
const info = (m) => console.log(`       ${m}`);

console.log("\n=== 1. Node 运行时 ===");
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj > 22 || (maj === 22 && min >= 18)) pass(`node ${process.version}（≥22.18，可原生跑 .ts）`);
else fail(`node ${process.version} 低于 22.18，MCP 无法直跑 TS`);

console.log("\n=== 2. node:sqlite ===");
let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
  const probe = new DatabaseSync(":memory:");
  const v = probe.prepare("SELECT sqlite_version() AS v").get();
  pass(`node:sqlite 可用，SQLite ${v.v}`);
  probe.close();
} catch (e) {
  fail("node:sqlite 不可用", e.message);
  process.exit(1);
}

console.log("\n=== 3. FTS5 与中文分词 ===");
{
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
    pass("FTS5 编译可用");
  } catch (e) {
    fail("FTS5 不可用", e.message);
  }

  const sample = "重生之我在修仙世界当剑修";
  db.exec("CREATE VIRTUAL TABLE raw USING fts5(txt, tokenize='unicode61')");
  db.prepare("INSERT INTO raw(rowid, txt) VALUES (1, ?)").run(sample);
  const rawHit = db.prepare(`SELECT rowid FROM raw WHERE raw MATCH '"重生"'`).all();
  if (rawHit.length === 0)
    pass("unicode61 对中文确实失效（符合预期，所以必须 bigram）");
  else info("注意：unicode61 居然命中了，本机行为与预期不同，需复核");

  const { toIndexText, toMatchQuery } = await import("../src/core/db/fts.ts");
  db.exec("CREATE VIRTUAL TABLE bg USING fts5(txt)");
  db.prepare("INSERT INTO bg(rowid, txt) VALUES (1, ?)").run(toIndexText(sample));
  const cases = [
    ["重生", 1],
    ["修仙", 1],
    ["剑修", 1],
    ["系统", 0],
  ];
  let ok = true;
  for (const [q, expect] of cases) {
    const hits = db.prepare("SELECT rowid FROM bg WHERE bg MATCH ?").all(toMatchQuery(q));
    if (hits.length !== expect) {
      ok = false;
      fail(`bigram 查询「${q}」命中 ${hits.length} 条，期望 ${expect}`);
    }
  }
  if (ok) pass(`bigram 查询全部正确（token 示例：${toMatchQuery("重生修仙").slice(0, 60)}…）`);
  db.close();
}

console.log("\n=== 4. schema 与迁移 ===");
{
  const memPath = ":memory:";
  const { DatabaseSync: DS } = await import("node:sqlite");
  const db = new DS(memPath);
  const schema = fs.readFileSync(path.join(cwd, "src", "core", "db", "schema.sql"), "utf8");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(schema);
    const t = db
      .prepare(`SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
      .get();
    pass(`schema 建表成功，共 ${t.c} 张表`);
  } catch (e) {
    fail("schema 建表失败", e.message);
  }

  // 幂等：再跑一遍不应报错
  try {
    db.exec(schema);
    pass("迁移幂等（二次执行无报错）");
  } catch (e) {
    fail("迁移不幂等", e.message);
  }

  // 外键
  try {
    db.prepare("INSERT INTO chapter_version (id, chapter_id, version, content, source, created_at) VALUES (?,?,?,?,?,?)").run(
      "x", "nonexistent", 1, "t", "gen", Date.now(),
    );
    fail("外键未生效（插入孤立 chapter_version 竟然成功）");
  } catch {
    pass("外键生效（孤立子行被拒）");
  }

  // 1:1 触发器
  try {
    const t0 = Date.now();
    db.prepare(
      `INSERT INTO project (id,title,status,phase,target_chapters,chapter_words,world_digest_v,created_at,updated_at)
       VALUES ('p1','t','setup','setup',60,2300,0,?,?)`,
    ).run(t0, t0);
    db.prepare(
      `INSERT INTO outline_chapter (id,project_id,chapter_idx,volume_idx,source,status,goal,word_budget,edited_by,created_at,updated_at)
       VALUES ('o1','p1',1,1,'opening','pending_text','目标',2300,'ai',?,?)`,
    ).run(t0, t0);
    db.prepare(
      `INSERT INTO chapter (id,project_id,chapter_idx,title,content,word_count,status,source,current_version,created_at,updated_at)
       VALUES ('c1','p1',1,'第1章','',0,'draft','gen',1,?,?)`,
    ).run(t0, t0);
    const link = db.prepare("SELECT chapter_id FROM outline_chapter WHERE id='o1'").get();
    if (link.chapter_id === "c1") pass("章纲⟷正文 1:1 触发器正常回填");
    else fail("1:1 触发器未生效", JSON.stringify(link));
  } catch (e) {
    fail("1:1 触发器测试异常", e.message);
  }
  db.close();
}

console.log("\n=== 5. 依赖 ===");
{
  const need = ["next", "react", "react-dom", "zod", "@modelcontextprotocol/sdk", "tailwindcss", "typescript"];
  const missing = need.filter((p) => !fs.existsSync(path.join(cwd, "node_modules", p, "package.json")));
  if (missing.length === 0) pass(`${need.length} 个核心依赖已就位`);
  else fail(`缺少依赖：${missing.join(", ")}`);
}

console.log(`\n${failed === 0 ? "\x1b[32m全部通过\x1b[0m" : `\x1b[31m${failed} 项失败\x1b[0m`}\n`);
process.exit(failed === 0 ? 0 : 1);
