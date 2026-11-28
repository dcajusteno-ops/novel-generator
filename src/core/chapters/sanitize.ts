import { sanitizeRealia } from "./realia.ts";
/**
 * 正文落库前的兜底清洗。
 *
 * 两类脏数据实测来自模型/网关侧（不是项目拼装或渲染产生的）：
 *  1. U+FFFD（替换字符）：网关侧编解码失败时会在流里吐出「�」，落库后在前端
 *     不同字体下会显示成「◆」或「�」。直连网关抓原始 SSE 已复现——字节里就是
 *     合法的 EF BF BD 三元组，模型返回的就是脏字符。
 *  2. 整段复读：模型跑飞时进入自回归复读，同一段话成环重复十几次（实测第 23 章
 *     目标 2300 字跑出 14115 字，225 段里 31 段重复、单段最高重复 14 次）。
 *
 * 这两类脏数据一旦落库会污染体检、检索索引和后续章节的上下文，所以在
 * cleanChapterText 这一层统一清掉。清洗是保守的：只去替换字符和「整段完全相同」
 * 的长段落，不改写句子、不盲截内容。
 */

/** 落单的 UTF-16 代理项（写库时会被替换成 U+FFFD） */
const LONE_SURROGATE_SRC = "(?:[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF])";

/** 带 g 的正则自带 lastIndex 状态，每次都新建，避免跨调用互相干扰 */
function loneSurrogateRe(): RegExp {
  return new RegExp(LONE_SURROGATE_SRC, "g");
}

/** U+FFFD 及其连续段 */
const REPLACEMENT_CHARS = /\uFFFD+/g;

/** 去 U+FFFD 后可能留下的双空格 / 行首行尾空白 */
const DANGLING_SPACE = /[ \t]{2,}/g;

/** 短于此长度的行不参与去重：「……」这类短句重复是有意的修辞 */
const MIN_DUPLICATE_LEN = 12;

/** 去掉替换字符 U+FFFD 与落单代理项。 */
export function scrubBrokenChars(raw: string): string {
  if (!raw) return raw;
  let t = raw.replace(loneSurrogateRe(), "").replace(REPLACEMENT_CHARS, "");
  // 只收掉因删除造成的多余空格，不动中文标点之间的正常排版
  t = t.replace(DANGLING_SPACE, " ").replace(/[ \t]+\n/g, "\n");
  return t;
}

/** 正文里是否还有 U+FFFD / 落单代理项（体检、测试、UI 提示用） */
export function hasBrokenChars(text: string): boolean {
  return /\uFFFD/.test(text) || new RegExp(LONE_SURROGATE_SRC).test(text);
}

/** 数一下有多少个坏字符（给「清洗正文」回显用） */
export function countBrokenChars(text: string): number {
  return (text.match(REPLACEMENT_CHARS) || []).join("").length + (text.match(loneSurrogateRe()) || []).length;
}

/**
 * 去掉整段复读：同一段落重复出现时保留首次、丢弃后续副本。
 *
 * 只对「整段完全相同」且长度 ≥ 12 字符的段落生效；命中后顺带收掉多出来的空行。
 * 不做相似度判断——模型复读是逐字相同的，模糊匹配反而会误删正常的呼应段落。
 */
export function dedupeRepeatedParagraphs(raw: string): string {
  if (!raw) return raw;
  const lines = raw.split("\n");
  const seen = new Set<string>();
  const kept: string[] = [];
  let dropped = 0;
  for (const line of lines) {
    const key = line.trim();
    if (key.length >= MIN_DUPLICATE_LEN) {
      if (seen.has(key)) {
        dropped++;
        continue;
      }
      seen.add(key);
    }
    kept.push(line);
  }
  if (dropped === 0) return raw;
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 数一下有多少段是复读的副本（首次出现不算重复，给「清洗正文」回显用） */
export function countDuplicateParagraphs(text: string): number {
  const seen = new Set<string>();
  let dropped = 0;
  for (const line of text.split("\n")) {
    const key = line.trim();
    if (key.length < MIN_DUPLICATE_LEN) continue;
    if (seen.has(key)) dropped++;
    else seen.add(key);
  }
  return dropped;
}

/**
 * 归一化比较键：只留文字与数字，去掉空白、标点与符号。
 *
 * 逐字比较会漏掉「只改了一个标点/引号」的复读：实测第 25 章「“追！”男人喊。」
 * 整行重复 16 次，去掉标点后是「追男人喊」，逐字比较时每次都不一样。
 */
function compareKey(line: string): string {
  return line.replace(/[\s\p{P}\p{S}]/gu, "");
}

/** 近似判重的归一化最短长度：短于此的行属于有意的修辞（「……」「不。」），不参与判重 */
const MIN_NEAR_LEN = 8;

/** 短行连续复读达到这个次数就折叠：系统面板/同一句喊话刷屏（实测第 45/48 章连刷 9–14 次） */
const SHORT_LINE_MIN_REPEATS = 3;

/**
 * 近似去重：按归一化比较键判重，保留首次出现。
 *
 * 和 dedupeRepeatedParagraphs 的区别只在「怎么算同一行」：这里是去掉标点后的比较，
 * 所以「【当前积分：1300】」与「当前积分1300」算同一行，「“追！”男人喊。」与
 * 「追男人喊」也算同一行。仍然只做整行判重，不做相似度，不改写句子。
 */
export function dedupeNearRepeatedParagraphs(raw: string): string {
  if (!raw) return raw;
  const seen = new Set<string>();
  const kept: string[] = [];
  let dropped = 0;
  for (const line of raw.split("\n")) {
    const key = compareKey(line);
    if (key.length >= MIN_NEAR_LEN) {
      if (seen.has(key)) {
        dropped++;
        continue;
      }
      seen.add(key);
    }
    kept.push(line);
  }
  if (dropped === 0) return raw;
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 折叠「连续同一行」的短行刷屏：同一行连着出现 3 次以上，只留第一次。
 *
 * 只处理连续的run（中间隔着别的段落就不算），所以正常的隔段呼应不会被误删。
 * 空行不打断 run：面板行之间常夹空行。
 */
export function collapseRepeatedShortLines(raw: string): string {
  if (!raw) return raw;
  const lines = raw.split("\n");
  const keys = lines.map((line) => compareKey(line));
  const drop = new Array<boolean>(lines.length).fill(false);
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const key = keys[i]!;
    if (!key) continue;
    // 数一下这段 run 的长度（run 允许中间夹空行），只有 ≥3 次才折叠
    let runLen = 1;
    for (let j = i + 1; j < lines.length; j++) {
      if (!keys[j]) continue;
      if (keys[j] !== key) break;
      runLen++;
    }
    if (runLen >= SHORT_LINE_MIN_REPEATS) {
      for (let j = i + 1; j < lines.length; j++) {
        if (!keys[j]) continue;
        if (keys[j] !== key) break;
        drop[j] = true;
      }
      changed = true;
    }
    i += runLen - 1;
  }
  if (!changed) return raw;
  const kept = lines.filter((_, idx) => !drop[idx]);
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 近似段判重要求共享的句子数：只共享一句的段落是呼应，不是复读 */
const NEAR_PARA_MIN_SHARED = 2;

/** 近似段判重的 Jaccard 阈值：两句以上且重合过半才当成同一段的变体 */
const NEAR_PARA_MIN_SIM = 0.5;

/** 只在这个段距内寻找同段变体（模型复读是局部的，隔太远是有意呼应） */
const NEAR_PARA_MAX_SPAN = 80;

/** 前缀变体的最短长度：短于此的段落是正文里的正常衔接，不参与合并 */
const NEAR_PARA_MIN_PREFIX = 24;

/** 前缀变体的长度比下限：截断副本至少要有正本的 40% 才认 */
const NEAR_PARA_MIN_RATIO = 0.4;

/** 段落拆句后的比较键集合（只收 ≥10 字的句子，短句太容易重合） */
function sentenceKeys(line: string): Set<string> {
  const keys = new Set<string>();
  for (const part of line.split(/(?<=[。！？…])/)) {
    const key = compareKey(part);
    if (key.length >= 10) keys.add(key);
  }
  return keys;
}

/**
 * 合并「同一段的近似变体」：模型跑飞时常把同一情景连着改写 3–5 遍（有的多一句
 * 心理描写、有的少一个动作），或者把上一版截断后又重发一遍，逐字/去标点判重都
 * 抓不到，但读起来就是同一段话重复。
 *
 * 两种判据：
 *  1. 句子集合重合：Jaccard ≥0.5 且共享 ≥2 句（同一段被改写几遍）
 *  2. 前缀包含：短的是长的开头、且短 ≥24 字、长度 ≥40%（截断后重发）
 *
 * 成组后只留最长的一份。只在真合并时重组文本，正常章零改动。
 */
export function collapseNearDuplicateParagraphs(raw: string): string {
  if (!raw) return raw;
  const lines = raw.split("\n");
  const paras: { at: number; key: string; keys: Set<string>; len: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!.trim();
    const key = compareKey(text);
    if (key.length < 20) continue;
    paras.push({ at: i, key, keys: sentenceKeys(text), len: text.length });
  }
  const isVariant = (a: (typeof paras)[number], b: (typeof paras)[number]): boolean => {
    let shared = 0;
    for (const key of b.keys) if (a.keys.has(key)) shared++;
    if (shared >= NEAR_PARA_MIN_SHARED) {
      const union = a.keys.size + b.keys.size - shared;
      if (shared / union >= NEAR_PARA_MIN_SIM) return true;
    }
    const [shorter, longer] = a.key.length <= b.key.length ? [a, b] : [b, a];
    return (
      shorter.key.length >= NEAR_PARA_MIN_PREFIX &&
      shorter.key.length >= longer.key.length * NEAR_PARA_MIN_RATIO &&
      longer.key.startsWith(shorter.key)
    );
  };
  const drop = new Set<number>();
  for (let a = 0; a < paras.length; a++) {
    const base = paras[a]!;
    if (drop.has(base.at)) continue;
    const group = [base];
    for (let b = a + 1; b < paras.length; b++) {
      const cand = paras[b]!;
      if (cand.at - base.at > NEAR_PARA_MAX_SPAN) break;
      if (drop.has(cand.at)) continue;
      if (!isVariant(base, cand) && !isVariant(cand, base)) continue;
      group.push(cand);
    }
    if (group.length < 2) continue;
    // 留最长的变体（信息最全），其余当复读副本丢掉
    group.sort((x, y) => y.len - x.len);
    for (const gone of group.slice(1)) drop.add(gone.at);
  }
  if (drop.size === 0) return raw;
  const kept = lines.filter((_, idx) => !drop.has(idx));
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 数一下有多少段是「同一段的变体」被合并掉（给清洗回显用） */
export function countNearDuplicateVariants(text: string): number {
  const before = text.split("\n").filter((line) => compareKey(line.trim()).length >= 20).length;
  const after = collapseNearDuplicateParagraphs(text).split("\n").filter((line) => compareKey(line.trim()).length >= 20).length;
  return Math.max(0, before - after);
}

/** 段内成环句：同一段里反复回到同一句话，只保留第一次 */
export function dedupeSentenceLoops(raw: string): string {
  if (!raw) return raw;
  let changed = false;
  const out = raw.split("\n").map((line) => {
    // 短段落不可能是成环复读，先挡掉，省得误删正常的呼应
    if (compareKey(line).length < 20) return line;
    const parts = line.split(/(?<=[。！？…])/);
    if (parts.length < 4) return line;
    const recent: string[] = [];
    const kept: string[] = [];
    let dropped = 0;
    for (const part of parts) {
      const key = compareKey(part);
      if (key.length >= 12 && recent.includes(key)) {
        dropped++;
        continue;
      }
      if (key) {
        recent.push(key);
        if (recent.length > 3) recent.shift();
      }
      kept.push(part);
    }
    if (dropped === 0) return line;
    changed = true;
    return kept.join("");
  });
  return changed ? out.join("\n") : raw;
}

/**
 * 跨段落重复句：同一句（去标点后 ≥14 字）在本章里只留第一次出现。
 *
 * 实测的损伤形态是「一段 = 上半截（自己的新内容）+ 下半截（前面某段的一整句）」，
 * 段落级近似去重靠 Jaccard 抓不到这种只重了半段的情况（2 句里重 1 句 = 0.33），
 * 所以要在句子这一层补齐。阈值取 14 字，是为了不碰「不。」「你猜。」这类有意的重复
 * 短句；删完若段落不足 8 字则整段保留，避免把正文删空。
 */
const CROSS_SENT_MIN = 14;

export function dedupeRepeatedSentences(raw: string): string {
  if (!raw) return raw;
  const seen = new Set<string>();
  let changed = false;
  const out = raw.split("\n").map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    const parts = trimmed.split(/(?<=[。！？…])/);
    if (parts.length < 2) {
      const key = compareKey(trimmed);
      if (key.length >= CROSS_SENT_MIN) seen.add(key);
      return line;
    }
    const kept: string[] = [];
    let dropped = 0;
    for (const part of parts) {
      const key = compareKey(part);
      if (key.length < CROSS_SENT_MIN) {
        kept.push(part);
        continue;
      }
      if (seen.has(key)) {
        dropped++;
        continue;
      }
      seen.add(key);
      kept.push(part);
    }
    if (dropped === 0) return line;
    const joined = kept.join("").trim();
    if (!joined || compareKey(joined).length < 8) return line;
    changed = true;
    return joined;
  });
  return changed ? out.join("\n") : raw;
}

/** 跨段落重复句的「多出来」字数（给清洗回显与门禁用） */
export function countRepeatedSentences(text: string): number {
  const seen = new Set<string>();
  let extra = 0;
  for (const line of text.split("\n")) {
    for (const part of line.trim().split(/(?<=[。！？…])/)) {
      const key = compareKey(part);
      if (key.length < CROSS_SENT_MIN) continue;
      if (seen.has(key)) extra += key.length;
      else seen.add(key);
    }
  }
  return extra;
}

/** 数一下有多少段是「只差标点」的复读副本（首次出现不算，给清洗回显用） */
export function countNearDuplicateParagraphs(text: string): number {
  const seen = new Set<string>();
  let dropped = 0;
  for (const line of text.split("\n")) {
    const key = compareKey(line);
    if (key.length < MIN_NEAR_LEN) continue;
    if (seen.has(key)) dropped++;
    else seen.add(key);
  }
  return dropped;
}

/**
 * 把直引号 " 换成中文引号 “ ”。模型偶尔会输出半角引号（实测第 15 章续写、
 * 第 30 章整章都是半角），混在中文里很难看。按出现顺序成对替换：奇数个落单时
 * 最后一个按“开引号”处理，不影响其余文字。
 */
export function normalizeStraightQuotes(raw: string): string {
  if (!raw.includes('"')) return raw;
  return raw
    .split("\n")
    .map((line) => {
      if (!line.includes('"')) return line;
      let open = true;
      return line.replace(/"/g, () => {
        const ch = open ? "\u201c" : "\u201d";
        open = !open;
        return ch;
      });
    })
    .join("\n");
}

/**
 * 一次跑完整套清洗，顺序有意义：
 *  1. 先修字符（U+FFFD/落单代理项）与半角引号，否则脏字符会污染后续的比较键
 *  2. 整行去重（逐字）——最保守，先干掉逐字复读
 *  3. 近似去重（去标点后比较）——干掉「只改标点」的复读
 *  4. 合并近似段变体——同一情景被改写好几遍（逐字/去标点都不同）
 *  5. 短行刷屏折叠——面板行/同一句喊话连续重复
 *  6. 段内成环句——同一段里绕回原句
 *
 * 每一步都只在真有删除时才重组文本，没命中就原样返回（保证幂等、不扰动正常正文）。
 */
/** 稿务编号：带括号的「第 72 章 / 第 6 卷 / 第三节」，模型会把它抄进系统面板 */
const META_REF_RE = /[（(【\[「]\s*第\s*[0-9０-９〇零一二三四五六七八九十百千]+\s*[章卷节回]\s*[）)】\]」]/g;
/** 裸的阿拉伯数字编号（正文里出现一定是稿务泄漏，中文数字放行以免误伤「第一章」这类引用） */
const META_BARE_RE = /第\s*[0-9０-９]+\s*[章卷节回]/g;
/** 「本章 / 上一章 / 下一章」这类稿务指代：正文里出现一定是模型把稿务信息写进了故事 */
const META_PREV_RE = /上\s*[一]?\s*[章节卷]/g;
const META_NEXT_RE = /下\s*[一]?\s*[章节卷]/g;
const META_SELF_RE = /[（(【\[「]?\s*本[章节]\s*[）)】\]」]?/g;

/**
 * 去掉正文里的稿务编号（第 X 章 / 第 X 卷 / 本章）。
 * 模型会把「本章是第 72 章」抄进系统面板的任务文本，读者看到会出戏。
 */
export function stripMetaMarkers(raw: string): string {
  const before = raw;
  let t = raw.replace(META_REF_RE, "");
  t = t.replace(META_BARE_RE, "");
  // 「上一章/上一卷」改写成「之前」，「下一章」改写成「之后」，直接删会把句子读断
  t = t.replace(META_PREV_RE, "之前");
  t = t.replace(META_NEXT_RE, "之后");
  t = t.replace(META_SELF_RE, "");
  if (t === before) return raw;
  // 只清理掉编号后留下的空括号与重复标点
  t = t.replace(/[（(【]\s*[）)】]/g, "");
  t = t.replace(/([，、；：])\1+/g, "$1");
  return t;
}

export function sanitizeChapterText(raw: string, projectId?: string | null): string {
  let t = dedupeRepeatedParagraphs(
    sanitizeRealia(stripMetaMarkers(normalizeStraightQuotes(scrubBrokenChars(raw))), projectId),
  );
  t = dedupeNearRepeatedParagraphs(t);
  t = collapseNearDuplicateParagraphs(t);
  t = collapseRepeatedShortLines(t);
  t = dedupeSentenceLoops(t);
  t = dedupeRepeatedSentences(t);
  return t;
}
