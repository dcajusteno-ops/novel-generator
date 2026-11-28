import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * PDF 导出：项目里没有能排中文的 PDF 库，所以走「先排 HTML，再用本机 Edge/Chrome 打印成 PDF」这条路。
 * 好处是字形和 Word 一致（宋体、首行缩进、分页），坏处是依赖机器上装了 Chromium 系浏览器。
 */
export interface PrintChapter {
  heading: string;
  paragraphs: string[];
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildPrintHtml(opts: { title: string; intro?: string; chapters: PrintChapter[] }): string {
  const intro = opts.intro?.trim();
  const body: string[] = [
    `<h1 class="book-title">${esc(opts.title)}</h1>`,
  ];
  if (intro) {
    body.push(`<div class="intro">${intro
      .split(/\n+/)
      .map((line) => `<p>${esc(line.trim())}</p>`)
      .join("")}</div>`);
  }
  opts.chapters.forEach((c) => {
    body.push('<section class="chapter">');
    body.push(`<h2>${esc(c.heading)}</h2>`);
    body.push(...c.paragraphs.map((p) => `<p>${esc(p)}</p>`));
    body.push("</section>");
  });

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/><title>${esc(opts.title)}</title>
<style>
  @page { size: A4; margin: 20mm 18mm 20mm 18mm; }
  html, body { margin: 0; padding: 0; }
  body { font-family: "SimSun", "宋体", "Songti SC", serif; font-size: 12pt; line-height: 1.5; color: #000; }
  h1.book-title { font-size: 22pt; text-align: center; margin: 0 0 18pt; font-weight: 700; page-break-after: avoid; }
  .intro { margin: 0 0 18pt; }
  .intro p { margin: 0 0 6pt; text-indent: 0; line-height: 1.5; }
  section.chapter { page-break-before: always; }
  h2 { font-size: 16pt; font-weight: 700; text-align: center; margin: 0 0 12pt; page-break-after: avoid; }
  p { margin: 0 0 0.7em; text-indent: 2em; text-align: justify; }
</style></head>
<body>
${body.join("\n")}
</body></html>`;
}

function candidateBrowsers(): string[] {
  const fromEnv = process.env.NOVEL_PDF_BROWSER?.trim();
  if (fromEnv) return [fromEnv];

  if (process.platform === "win32") {
    const roots = [
      process.env["PROGRAMFILES(X86)"],
      process.env.PROGRAMFILES,
      process.env.LOCALAPPDATA,
    ].filter((v): v is string => Boolean(v));
    const rels = [
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["Google", "Chrome", "Application", "chrome.exe"],
    ];
    const out: string[] = [];
    for (const root of roots) for (const rel of rels) out.push(path.join(root, ...rel));
    // 系统级安装的固定路径兜底
    out.push("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
    out.push("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe");
    out.push("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    return out;
  }

  if (process.platform === "darwin") {
    return [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }

  return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
}

export function findPdfBrowser(): string | null {
  for (const candidate of candidateBrowsers()) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* 读不到的路径直接跳过 */
      }
    } else {
      // PATH 里的裸命令交给 spawn 自己找，先信任一次
      return candidate;
    }
  }
  return null;
}

export function htmlToPdf(html: string): Buffer {
  const browser = findPdfBrowser();
  if (!browser) {
    throw new Error("未找到可用的浏览器（Edge/Chrome）来生成 PDF；可以用环境变量 NOVEL_PDF_BROWSER 指定浏览器路径");
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novel-pdf-"));
  try {
    const htmlPath = path.join(dir, "book.html");
    const pdfPath = path.join(dir, "book.pdf");
    fs.writeFileSync(htmlPath, html, "utf8");

    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-sync",
      "--mute-audio",
      `--user-data-dir=${path.join(dir, "profile")}`,
      "--no-pdf-header-footer",
      `--print-to-pdf=${pdfPath}`,
      pathToFileURL(htmlPath).href,
    ];

    const res = spawnSync(browser, args, { timeout: 120_000, windowsHide: true });
    if (!fs.existsSync(pdfPath)) {
      const err = (res.stderr ? res.stderr.toString("utf8") : "").trim().slice(0, 400);
      throw new Error(`浏览器没能生成 PDF${err ? `：${err}` : ""}`);
    }
    return fs.readFileSync(pdfPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
