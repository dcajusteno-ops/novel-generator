import { ensureMigrated } from "@/core/db/migrate";
import { now, ulid } from "@/core/util/id";
import { countCjk } from "@/core/quality/metrics";
import { stripMarkdownProse, hasMarkdownArtifacts } from "@/core/chapters/markdown";
import { extractChapterState } from "@/core/state/state";
import { indexDoc } from "@/core/db/fts";
import { pruneChapterVersions } from "@/core/chapters/versions";
import { tx } from "@/core/db/tx";
import { handleError, fail, ok } from "@/server/http";

export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string; idx: string }> };

/**
 * 清理一章正文里的 markdown 语法（加粗、标题、列表、代码块、表格、链接）。
 *
 * 只删格式标记，不改动文字内容；有改动才写 repair 版本，可回滚。
 */
export async function POST(_req: Request, ctx: Ctx) {
  try {
    const { id, idx } = await ctx.params;
    const chapterIdx = Number(idx);
    if (!Number.isInteger(chapterIdx) || chapterIdx < 1) return fail("BAD_CHAPTER", "章节号不合法");

    const db = ensureMigrated();
    const row = db
      .prepare(`SELECT id, content, word_count, status, current_version FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
      .get(id, chapterIdx) as unknown as
      | { id: string; content: string; word_count: number; status: string; current_version: number }
      | undefined;
    if (!row) return fail("NOT_FOUND", "这一章还没有正文", 404);

    const cleaned = stripMarkdownProse(row.content);
    if (!cleaned.changed) {
      return ok({ changed: false, before: row.word_count, after: row.word_count, artifacts: hasMarkdownArtifacts(row.content) });
    }

    const cjk = countCjk(cleaned.text);
    const version = (row.current_version ?? 1) + 1;
    const t = now();
    tx(db, () => {
      db.prepare(`UPDATE chapter SET content = ?, word_count = ?, current_version = ?, updated_at = ? WHERE id = ?`).run(
        cleaned.text,
        cjk,
        version,
        t,
        row.id,
      );
      db.prepare(
        `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
      ).run(ulid(), row.id, version, cleaned.text, cjk, `清理 markdown 格式（${row.word_count}→${cjk} 字）`, t);
    });
    try {
      indexDoc(db, { projectId: id, docKind: "chapter", refId: String(chapterIdx), title: cleaned.text.slice(0, 20), text: cleaned.text });
    } catch {
      /* 索引失败不影响正文 */
    }
    try {
      pruneChapterVersions(id, chapterIdx, db);
    } catch {
      /* 版本清理失败不影响正文 */
    }
    // 正文变了，状态卡按旧文本抽取会过期：顺手重抽一次（失败不影响正文）
    await extractChapterState(id, chapterIdx, db, { force: true }).catch(() => null);

    return ok({ changed: true, before: row.word_count, after: cjk, version });
  } catch (e) {
    return handleError(e);
  }
}
