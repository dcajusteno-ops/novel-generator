/**
 * 清理正文里的 markdown 语法（加粗、标题、列表、代码块、表格、链接）。
 *
 * 默认 dry-run，只列清单；加 --apply 才写库（每章写一条 repair 版本，可回滚）。
 *
 * 用法：
 *   node scripts/clean-markdown.mjs                 # 扫描全部项目，只列清单
 *   node scripts/clean-markdown.mjs --apply         # 真正清理
 *   PROJ=01M7... node scripts/clean-markdown.mjs    # 只处理一个项目
 */

import { ensureMigrated } from "../src/core/db/migrate.ts";
import { now, ulid } from "../src/core/util/id.ts";
import { countCjk } from "../src/core/quality/metrics.ts";
import { hasMarkdownArtifacts, stripMarkdownProse } from "../src/core/chapters/markdown.ts";
import { indexDoc } from "../src/core/db/fts.ts";
import { pruneChapterVersions } from "../src/core/chapters/versions.ts";
import { tx } from "../src/core/db/tx.ts";

const apply = process.argv.includes("--apply");
const onlyProject = process.env.PROJ ?? null;
const db = ensureMigrated();

const projects = (
  onlyProject
    ? db.prepare("SELECT id, title FROM project WHERE id = ?").all(onlyProject)
    : db.prepare("SELECT id, title FROM project ORDER BY created_at").all()
);

let totalHit = 0;
let totalApplied = 0;

for (const p of projects) {
  const rows = db
    .prepare("SELECT id, chapter_idx, content, word_count, status, current_version FROM chapter WHERE project_id = ? ORDER BY chapter_idx")
    .all(p.id);
  const hits = rows.filter((r) => hasMarkdownArtifacts(r.content));
  if (!hits.length) continue;
  console.log(`\n《${p.title}》 ${hits.length}/${rows.length} 章含 markdown`);
  for (const r of hits) {
    const out = stripMarkdownProse(r.content);
    const cjk = countCjk(out.text);
    console.log(`  第 ${r.chapter_idx} 章：${r.word_count} → ${cjk} 字${apply ? "（已清理）" : ""}`);
    totalHit += 1;
    if (!apply || !out.changed) continue;
    const version = (r.current_version ?? 1) + 1;
    const t = now();
    tx(db, () => {
      db.prepare("UPDATE chapter SET content = ?, word_count = ?, current_version = ?, updated_at = ? WHERE id = ?").run(
        out.text,
        cjk,
        version,
        t,
        r.id,
      );
      db.prepare(
        `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
      ).run(ulid(), r.id, version, out.text, cjk, `清理 markdown 格式（${r.word_count}→${cjk} 字）`, t);
    });
    try {
      indexDoc(db, { projectId: p.id, docKind: "chapter", refId: String(r.chapter_idx), title: out.text.slice(0, 20), text: out.text });
    } catch {
      /* 索引失败不影响正文 */
    }
    try {
      pruneChapterVersions(p.id, r.chapter_idx, db);
    } catch {
      /* 版本清理失败不影响正文 */
    }
    totalApplied += 1;
  }
}

console.log(
  `\n${apply ? `已清理 ${totalApplied} 章` : `共 ${totalHit} 章待清理（dry-run，未写库）`}。${
    apply ? "" : "确认后加 --apply 执行。"
  }`,
);
