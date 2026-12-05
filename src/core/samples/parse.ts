/**
 * 样板书解析：把用户提供的整本 txt 拆成「元信息 + 章节标题序列 + 副本（世界）区间」。
 *
 * 只服务于「提炼画像」：真正喂给模型的不是原文，而是
 * 元信息、简介、副本表、标题样本（见 sampleDigest）。原文不进提示词，
 * 避免整本复刻，也避免把 4MB 正文塞进上下文。
 */

export interface SampleChapter {
  no: number;
  title: string;
  chars: number;
}

export interface SampleArc {
  /** 副本/世界名（去掉序号与「终/完结/番外」后缀） */
  name: string;
  from: number;
  to: number;
  chapters: number;
}

export interface ParsedSample {
  title: string;
  author: string | null;
  intro: string | null;
  chapterCount: number;
  charCount: number;
  arcs: SampleArc[];
  chapterTitles: SampleChapter[];
  /** 短标题样本：≤14 字、去掉「第N章」与目录编号的那批 */
  titles: string[];
}

const CHAPTER_LINE = /^(?:第\s*([0-9零〇一二三四五六七八九十百千两]+)\s*章[、:：\s]*|(\d{1,4})[、.]\s*)(.*)$/u;
const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/** 中文数字 → 阿拉伯数字（够用即可：1–9999） */
export function cnNumber(input: string): number {
  if (/^\d+$/.test(input)) return Number(input);
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const ch of input) {
    if (ch in CN_DIGITS) {
      digit = CN_DIGITS[ch]!;
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch]!;
      section += (digit || 1) * unit;
      digit = 0;
    } else {
      return total + section + digit;
    }
  }
  return total + section + digit;
}

/** 标题里的「副本名」：去掉尾部序号、去掉「终/完结/番外」尾巴 */
export function arcNameOf(rawTitle: string): string {
  let s = String(rawTitle ?? "").replace(/\s+/g, "").trim();
  s = s.replace(/[（(【\[]\s*番外[^）)】\]]*[）)】\]]$/u, "");
  s = s.replace(/^【?番外[^】]*】?$/u, "番外");
  s = s.replace(/(?:[·・\-—_]?)(?:完结|终章|终|完)$/u, "");
  s = s.replace(/[\s（(【\[]*\d+[\s）)】\]]*$/u, "");
  return s.trim();
}

function isExtraLike(name: string): boolean {
  // 番外/终章/大结局这类短章是「收尾」，不是新副本：并进上一个副本的区间
  return /^番外/u.test(name) || /^完结/u.test(name) || /^(?:大结局|全书完|尾声|终章)$/u.test(name);
}

/**
 * 从整本 txt 解析样书。零依赖，4MB 文件在 50ms 量级。
 * 章节按「行首 第N章」切；文件头的【书籍信息】【简介】块单独抽。
 */
export function parseNovelTxt(text: string): ParsedSample {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = raw.split("\n");

  // ---- 文件头：书名/作者/简介
  const headText = lines.slice(0, 80).join("\n");
  const title =
    (headText.match(/书名[：:]\s*《?([^》\n]+)》?/u)?.[1] ?? headText.match(/《([^》\n]{2,40})》/u)?.[1] ?? "").trim();
  const author = (headText.match(/作者[：:]\s*(\S+)/u)?.[1] ?? "").trim() || null;
  const introMatch = raw.match(/【简介】\s*\n([\s\S]*?)\n\s*(?:—{3,}|={3,}|第\s*[0-9零〇一二三四五六七八九十百千两]+\s*章)/u);
  const intro = introMatch ? introMatch[1].replace(/\n{2,}/g, "\n").trim() : null;

  // ---- 章节切分
  const chapters: SampleChapter[] = [];
  let current: { no: number; title: string; chars: number } | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const m = trimmed.match(CHAPTER_LINE);
    // 章标题行必须很短，且后面不是正文（避免把「第1章里她……」这种正文句子当标题）
    if (m && trimmed.length <= 60 && !/[。！？，、；：]/u.test(m[3] ?? "")) {
      if (current) chapters.push({ no: current.no, title: current.title, chars: current.chars });
      const no = m[1] ? cnNumber(m[1]) : Number(m[2]);
      current = { no, title: (m[3] ?? "").trim(), chars: 0 };
      continue;
    }
    if (current) current.chars += line.replace(/\s+/g, "").length;
  }
  if (current) chapters.push({ no: current.no, title: current.title, chars: current.chars });

  // 章号缺失/乱序时按出现顺序重编号
  chapters.forEach((c, i) => {
    if (!Number.isFinite(c.no) || c.no <= 0) c.no = i + 1;
  });

  // ---- 副本（世界）区间：连续同名归为一个副本
  const arcs: SampleArc[] = [];
  for (const c of chapters) {
    const name = arcNameOf(c.title);
    if (!name) continue;
    const last = arcs[arcs.length - 1];
    if (last && last.name === name) {
      last.to = c.no;
      last.chapters = last.to - last.from + 1;
    } else if (isExtraLike(name) && last) {
      // 番外/终章并进上一个副本的范围里，不单列
      last.to = c.no;
      last.chapters = last.to - last.from + 1;
    } else {
      arcs.push({ name, from: c.no, to: c.no, chapters: 1 });
    }
  }

  // 连续「一两个字的短句标题」（如「侍寝」「见太后」）其实是同一个副本的章名，
  // 逐个当副本会把结构切碎，这里合并成一条「短句组」，让副本节奏统计更接近真实。
  const runs: (SampleArc & { tinyRun?: boolean })[] = [];
  for (const a of arcs) {
    const tiny = a.chapters <= 2;
    const last = runs[runs.length - 1];
    if (tiny && last?.tinyRun) {
      last.to = a.to;
      last.chapters = last.to - last.from + 1;
      continue;
    }
    runs.push({ ...a, tinyRun: tiny });
  }
  for (const r of runs) {
    if (r.tinyRun && r.chapters >= 3) r.name = `短句组（${r.name}…）`;
  }
  arcs.length = 0;
  for (const r of runs) {
    const { tinyRun: _tiny, ...arc } = r;
    arcs.push(arc);
  }

  // ---- 标题样本：短、有人味的那批，最多 60 条
  const titles: string[] = [];
  for (const c of chapters) {
    const t = arcNameOf(c.title) || c.title.trim();
    if (!t || t.length > 14) continue;
    if (titles.includes(t)) continue;
    titles.push(t);
    if (titles.length >= 60) break;
  }

  const charCount = chapters.reduce((n, c) => n + c.chars, 0);
  return {
    title: title || "未命名样书",
    author,
    intro,
    chapterCount: chapters.length,
    charCount,
    arcs,
    chapterTitles: chapters,
    titles,
  };
}

/**
 * 提炼画像用的紧凑摘要（≤ 5000 字）：元信息 + 简介 + 副本表 + 标题样本。
 * 正文一句都不带 —— 提炼的是「法」，不是「文」。
 */
export function sampleDigest(p: ParsedSample, maxArcs = 40, maxTitles = 60): string {
  const arcLines = p.arcs
    .filter((a) => a.chapters >= 3)
    .slice(0, maxArcs)
    .map((a) => `- 第${a.from}–${a.to}章（${a.chapters}章）《${a.name}》`);
  const titleLines = p.titles.slice(0, maxTitles).map((t) => `「${t}」`).join(" ");
  return [
    `书名：${p.title}${p.author ? `（作者：${p.author}）` : ""}`,
    `规模：${p.chapterCount} 章 / ${p.charCount} 字`,
    p.intro ? `【简介】\n${p.intro}` : "",
    arcLines.length ? `【副本结构】（名为副本名，括号内为章数）\n${arcLines.join("\n")}` : "",
    titleLines ? `【章节标题样本】\n${titleLines}` : "",
  ]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 5200);
}
