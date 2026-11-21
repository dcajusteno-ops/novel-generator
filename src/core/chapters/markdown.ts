/**
 * 小说正文的 markdown 清理。
 *
 * 模型经常把正文写成 markdown：加粗 **、标题 #、列表 -、代码块 ```、表格、链接。
 * 小说正文里这些语法只会碍眼，且会被后续规则误判（例如结尾的 ** 让「章节完整度」失败）。
 * 这里只做保守清理：成对的强调标记、行首语法、代码围栏、链接；不碰正常的标点与引号。
 */

export interface MarkdownCleanup {
  text: string;
  /** 是否发生了改动 */
  changed: boolean;
  /** 清理前的字符数（含空白） */
  before: number;
  /** 清理后的字符数（含空白） */
  after: number;
}

function tidyBlankLines(text: string): string {
  return text
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

export function stripMarkdownProse(raw: string): MarkdownCleanup {
  const before = raw.length;
  let t = raw.replace(/\r\n/g, "\n");

  // 代码围栏（保留围栏里的内容，只去掉围栏本身）
  t = t.replace(/^```[^\n]*$/gm, "");
  t = t.replace(/^~~~[^\n]*$/gm, "");

  // 行级语法：标题、引用、列表项、分隔线
  t = t.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  t = t.replace(/^[ \t]*>[ \t]?/gm, "");
  t = t.replace(/^[ \t]*([-*+•])[ \t]+(?=\S)/gm, "");
  t = t.replace(/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/gm, "");

  // 表格分隔行；表格行去掉竖线、保留单元格文字
  t = t.replace(/^[ \t]*\|?[ \t:|-]+\|?[ \t]*$/gm, (line) => (line.includes("|") || /[-:]{3,}/.test(line) ? "" : line));
  t = t.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_m, inner: string) =>
    String(inner)
      .split("|")
      .map((c) => c.trim())
      .filter(Boolean)
      .join("　"),
  );

  // 链接 / 图片：保留可读文字
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // 行内强调与代码：成对才去掉，避免误伤单个 * 或 _
  for (let i = 0; i < 3; i++) {
    t = t.replace(/\*\*([^*\n]+)\*\*/g, "$1");
    t = t.replace(/__([^_\n]+)__/g, "$1");
    t = t.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1$2");
    t = t.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, "$1$2");
    t = t.replace(/`([^`\n]+)`/g, "$1");
  }

  // 行尾/行首残留的强调符号（模型常只加半对）
  t = t.replace(/[ \t]*\*\*[ \t]*$/gm, "");
  t = t.replace(/^[ \t]*\*\*[ \t]*/gm, "");
  t = t.replace(/[ \t]+$/gm, "");

  const text = tidyBlankLines(t);
  return { text, changed: text !== raw.replace(/\r\n/g, "\n").trim(), before, after: text.length };
}

/** 正文里是否还残留常见 markdown 标记（用于 UI 提示） */
export function hasMarkdownArtifacts(text: string): boolean {
  return (
    /^\s*#{1,6}\s/m.test(text) ||
    /```/.test(text) ||
    /\*\*[^*\n]+\*\*/.test(text) ||
    /^\s*[-*+]\s+\S/m.test(text) ||
    /^\s*\|.+\|\s*$/m.test(text) ||
    /\[[^\]]+\]\([^)]+\)/.test(text)
  );
}
