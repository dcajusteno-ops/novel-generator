import { ensureMigrated } from "@/core/db/migrate";
import { now, ulid } from "@/core/util/id";
import { countCjk } from "@/core/quality/metrics";
import { hasMarkdownArtifacts } from "@/core/chapters/markdown";
import { cleanChapterText } from "@/core/chapters/write";
import {
  countBrokenChars,
  countDuplicateParagraphs,
  countNearDuplicateParagraphs,
  countNearDuplicateVariants,
} from "@/core/chapters/sanitize";
import { extractChapterState } from "@/core/state/state";
import { indexDoc } from "@/core/db/fts";
import { pruneChapterVersions } from "@/core/chapters/versions";
import { tx } from "@/core/db/tx";
import { handleError, fail, ok } from "@/server/http";

export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string; idx: string }> };

/**
 * 清洗一章正文，手工版和落库前用的是同一套逻辑（cleanChapterText）：
 *  - markdown 语法（加粗、标题、列表、代码块、表格、链接）
 *  - U+FFFD 乱码（网关编解码失败的产物，前端显示成 ◆ 或 �）
 *  - 整段复读（模型跑飞时的成环重复）
 *
 * 不改写文字内容；有改动才写 repair 版本，可回滚。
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

    const brokenChars = countBrokenChars(row.content);
    const droppedParagraphs = countDuplicateParagraphs(row.content);
    const droppedNear = countNearDuplicateParagraphs(row.content);
    const mergedVariants = countNearDuplicateVariants(row.content);
    const cleaned = cleanChapterText(row.content, id);
    if (cleaned === row.content) {
      return ok({
        changed: false,
        before: row.word_count,
        after: row.word_count,
        artifacts: hasMarkdownArtifacts(row.content),
        brokenChars: 0,
        droppedParagraphs: 0,
        droppedNear: 0,
        mergedVariants: 0,
      });
    }

    const cjk = countCjk(cleaned);
    const version = (row.current_version ?? 1) + 1;
    const t = now();
    const noteBits = [`${row.word_count}→${cjk} 字`];
    if (brokenChars > 0) noteBits.push(`修 ${brokenChars} 个乱码字符`);
    if (droppedParagraphs > 0) noteBits.push(`删 ${droppedParagraphs} 段复读`);
    if (droppedNear > 0) noteBits.push(`删 ${droppedNear} 段近似复读`);
    if (mergedVariants > 0) noteBits.push(`合并 ${mergedVariants} 段变体`);
    tx(db, () => {
      db.prepare(`UPDATE chapter SET content = ?, word_count = ?, current_version = ?, updated_at = ? WHERE id = ?`).run(
        cleaned,
        cjk,
        version,
        t,
        row.id,
      );
      db.prepare(
        `INSERT INTO chapter_version (id, chapter_id, version, content, word_count, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, 'repair', ?, ?)`,
      ).run(ulid(), row.id, version, cleaned, cjk, `清洗正文（${noteBits.join("，")}）`, t);
    });
    try {
      indexDoc(db, { projectId: id, docKind: "chapter", refId: String(chapterIdx), title: cleaned.slice(0, 20), text: cleaned });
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

    return ok({
      changed: true,
      before: row.word_count,
      after: cjk,
      version,
      brokenChars,
      droppedParagraphs,
      droppedNear,
      mergedVariants,
    });
  } catch (e) {
    return handleError(e);
  }
}
