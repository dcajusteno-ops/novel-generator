import { buildZip } from "./zip.ts";

/**
 * EPUB 3 电子书：同样手写，不引第三方包。
 * 关键约束：mimetype 必须是包内第一个条目且不压缩，否则阅读器会拒收。
 */
export interface EpubChapter {
  id: string;
  title: string;
  paragraphs: string[];
}

export interface EpubOptions {
  title: string;
  author?: string;
  intro?: string;
  language?: string;
  bookId?: string;
  createdAt?: Date;
  chapters: EpubChapter[];
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

const STYLE_CSS = `body { font-family: "Songti SC", "SimSun", "Noto Serif CJK SC", serif; line-height: 1.7; margin: 0 0.6em; }
h1 { font-size: 1.5em; text-align: center; margin: 1.2em 0 0.6em; }
h2 { font-size: 1.15em; text-align: center; margin: 1.1em 0 0.7em; }
p { margin: 0 0 0.9em; text-indent: 0; }
.intro { color: #444; font-size: 0.95em; }
`;

function xhtml(title: string, body: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
<head><meta charset="utf-8"/><title>${esc(title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
${body}
</body>
</html>
`;
}

export function buildEpub(opts: EpubOptions): Buffer {
  const created = (opts.createdAt ?? new Date()).toISOString().replace(/\.\d+Z$/, "Z");
  const bookId = opts.bookId ?? `urn:uuid:novel-${created.replace(/[^0-9]/g, "")}`;
  const intro = opts.intro?.trim();
  const chapters = opts.chapters;

  const manifest: string[] = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
  ];
  const spine: string[] = [];
  const files: { name: string; data: string | Uint8Array; store?: boolean }[] = [
    { name: "mimetype", data: "application/epub+zip", store: true },
    {
      name: "META-INF/container.xml",
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`,
    },
  ];

  if (intro) {
    manifest.push('<item id="intro" href="intro.xhtml" media-type="application/xhtml+xml"/>');
    spine.push('<itemref idref="intro"/>');
    files.push({ name: "OEBPS/intro.xhtml", data: xhtml("简介", `<h1>${esc(opts.title)}</h1>\n<p class="intro">${esc(intro).replace(/\n+/g, "</p>\n<p class=\"intro\">")}</p>`) });
  }

  const navItems: string[] = intro ? ['<li><a href="intro.xhtml">简介</a></li>'] : [];
  chapters.forEach((c, i) => {
    const file = `chapter-${String(i + 1).padStart(3, "0")}.xhtml`;
    manifest.push(`<item id="${c.id}" href="${file}" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${c.id}"/>`);
    navItems.push(`<li><a href="${file}">${esc(c.title)}</a></li>`);
    const body = [`<h2>${esc(c.title)}</h2>`, ...c.paragraphs.map((p) => `<p>${esc(p)}</p>`)].join("\n");
    files.push({ name: `OEBPS/${file}`, data: xhtml(c.title, body) });
  });

  files.push({
    name: "OEBPS/nav.xhtml",
    data: xhtml(
      "目录",
      `<nav epub:type="toc" id="toc">\n<h1>目录</h1>\n<ol>\n${navItems.join("\n")}\n</ol>\n</nav>`,
    ),
  });
  files.push({ name: "OEBPS/style.css", data: STYLE_CSS });
  files.push({
    name: "OEBPS/content.opf",
    data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="zh-CN">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="book-id">${esc(bookId)}</dc:identifier>
<dc:title>${esc(opts.title)}</dc:title>
<dc:language>${esc(opts.language ?? "zh-CN")}</dc:language>
${opts.author?.trim() ? `<dc:creator>${esc(opts.author.trim())}</dc:creator>` : ""}
<dc:description>${esc(intro ?? "")}</dc:description>
<meta property="dcterms:modified">${created}</meta>
</metadata>
<manifest>
${manifest.join("\n")}
</manifest>
<spine>
${spine.join("\n")}
</spine>
</package>
`,
  });

  return buildZip(files, opts.createdAt);
}
