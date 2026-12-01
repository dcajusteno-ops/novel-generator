/**
 * 章节文本度量。移植自 `webnovel-write/scripts/novel.py check`，但修掉两处会误判的实现：
 *
 * 修正 B3：AI 味词表里有互相包含的条目（静静⊂静静地、仿佛⊂空气仿佛凝固/仿佛在诉说、
 *           莫名⊂莫名地、与此同时⊂与此同时的）。Python 版对每个词单独 str.count，
 *           同一处会被计两次，导致命中数虚高。这里改为**最长匹配、不重叠扫描**。
 *           注意：不能简单删掉短词——「仿佛」独立出现时必须仍然被计入。
 *
 * 修正 B4：Python 版只把「以引号开头的段落」算作对话段，但中文小说大量对话写作
 *           `张三说：“……”`，段落以人名开头，会被漏算，对话占比因此系统性偏低。
 *           这里改为「段内引号内容占该段汉字数 ≥30% 即判对话段」。
 */

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]/u;
const SENT_RE = /[。！？!?…]+/;

/** 与 novel.py 完全一致的 60 词表（顺序也保持一致，便于对拍） */
export const AI_WORDS: string[] = [
  "缓缓", "微微", "淡淡", "轻轻", "静静", "默默", "深深", "慢慢",
  "不禁", "不由得", "不由自主", "顿时", "瞬间", "刹那", "霎时间",
  "仿佛", "宛如", "犹如", "好似", "似乎", "好像", "恍若",
  "一丝", "一抹", "一缕", "几分", "些许", "隐约", "莫名", "莫名地",
  "深邃", "意味深长", "不容置疑", "显而易见", "毫无疑问", "不言而喻",
  "嘴角勾起", "嘴角扬起", "瞳孔骤缩", "瞳孔一缩", "眼中闪过", "眼底闪过",
  "深吸一口气", "叹了口气", "空气仿佛凝固", "气氛变得", "心中暗道", "心中一震",
  "与此同时", "与此同时的", "总而言之", "换句话说", "也就是说", "这意味着",
  "无声地", "静静地", "仿佛在诉说", "这一切", "让他没有想到的是", "连他自己都没有想到",
];

/** 解释腔拆分：硬门禁只盯真正的「说明文腔」，因为/所以/于是 只做提示 */
export const EXPLAIN_HARD = ["这意味着", "这说明", "也就是说", "换句话说", "之所以", "总而言之", "不言而喻"];
export const EXPLAIN_SOFT = ["因为", "所以", "于是", "只好", "只能"];

export const FILLER = ["的话", "其实", "真的", "确实", "然后", "接着", "旋即", "随即"];

/** 章末断章信号（沿用 novel.py 的粗判，再补断章六式的关键词与"揭示型"结尾） */
export const HOOK_SIGNALS = [
  // 语气/转折
  "?", "？", "却", "突然", "竟然", "没想到", "原来", "不知", "只见",
  // 具体物件/声音
  "门", "电话", "响", "空了", "睁开了", "一模一样",
  // 时间压力
  "三个时辰", "三天", "今晚", "现在",
  // 未说完
  "——",
  // 揭示型结尾：一行字 / 名单 / 多了一个东西
  "写着", "上面有", "一行字", "名单", "不见了", "多了一个", "最后一个",
  // 异常画面：远处出现不该出现的东西 / 数量对不上
  "远处", "不对劲", "多出", "少了一个", "少了个人",
  // 代价/追杀/下一次：章末把压力推到下一章
  "代价", "追着", "逃不掉", "下一次",
];

/**
 * 章末断章的「句式」信号。
 *
 * 关键词表只认字面词，于是「复盘那间会议室，今天下午只坐了一个人」这种真断章
 * （读者会追问"那另一个人是谁"）被误判成平收，逼着模型反复重写同一个结尾，
 * 甚至把好好的断章改坏。这里补一层句式判断：问句收尾、话被打断、人数/物件对不上、
 * 「只有」「只坐」这类孤身/异常句式，都算留了钩子。
 */
export const HOOK_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "问句收尾", re: /[?？]\s*[”’」』]?\s*$/ },
  { name: "话被打断", re: /——\s*[”’」』]?\s*$/ },
  { name: "只/仅＋反常细节", re: /(只|仅|就)[^。！？\n“”]{0,10}(坐|剩|站着|站着一个人|有一个人|来了|剩下)/ },
  { name: "人数对不上", re: /(少了一个人|多了一个人|多出一个人|只有一个人|一个人也没有|没有一个人|空无一人|多出个人)/ },
  { name: "人和事不对", re: /(不是他|不是她|另有其人|不该在这里|不该出现|怎么会是他|怎么可能是|不可能出现)/ },
  { name: "动作未完成", re: /(刚要|正要|刚想|话没说完|还没说完|就在这时候|就在这时)/ },
  { name: "转折见异常", re: /(可|但|然而|偏偏)[^。！？\n“”]{0,14}(不对|不一样|变了|没了|不见了|空了|换了)/ },
];

export interface PhraseHit {
  word: string;
  count: number;
}

/**
 * 最长匹配、不重叠扫描。
 * 用首字分桶，避免 2500 字 × 60 词的朴素 O(n·m)。
 */
export function scanPhrases(text: string, phrases: string[]): PhraseHit[] {
  const buckets = new Map<string, string[]>();
  for (const p of phrases) {
    const head = p[0];
    const arr = buckets.get(head);
    if (arr) arr.push(p);
    else buckets.set(head, [p]);
  }
  for (const arr of buckets.values()) arr.sort((a, b) => b.length - a.length);

  const counts = new Map<string, number>();
  let i = 0;
  while (i < text.length) {
    const candidates = buckets.get(text[i]);
    if (candidates) {
      let matched: string | null = null;
      for (const p of candidates) {
        if (text.startsWith(p, i)) {
          matched = p;
          break;
        }
      }
      if (matched) {
        counts.set(matched, (counts.get(matched) ?? 0) + 1);
        i += matched.length;
        continue;
      }
    }
    i++;
  }
  return [...counts.entries()]
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count || b.word.length - a.word.length);
}

export function countCjk(text: string): number {
  let n = 0;
  for (const ch of text) if (CJK_RE.test(ch)) n++;
  return n;
}

/** 平台口径（番茄/起点后台按含标点字符数统计） */
export function countPlatformChars(text: string): number {
  return text.replace(/\s/g, "").length;
}

/** 提取成对引号里的内容（中英四种引号） */
/** 段内引号内容占汉字数 ≥30% 即对话段；短引语 + 对话提示词也算 */
const DIALOG_CUE = /说|问|道|答|喊|叫|低声|冷笑|嘟囔|喝|吼|开口|反问|补了一句/;

export function quotedSpans(paragraph: string): string[] {
  const out: string[] = [];
  const re = /[“"]([^”"]{0,400})[”"]|「([^」]{0,400})」|『([^』]{0,400})』/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(paragraph)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

export interface ParagraphInfo {
  index: number;
  text: string;
  cjk: number;
  isDialog: boolean;
  dialogRatio: number;
}

export interface Metrics {
  /** 汉字数（内部统一口径） */
  cjk: number;
  /** 含标点字符数（平台口径） */
  platformChars: number;
  paraCount: number;
  avgParaLen: number;
  dialogParagraphs: number;
  /** 对话段占段落比（传统口径） */
  dialogRatio: number;
  /** 引号内汉字占全章汉字比：Kimi 这类短对话多的文本，段占比会虚高，字占比更接近读者感受 */
  dialogCharRatio: number;
  sentCount: number;
  avgSentLen: number;
  maxSentLen: number;
  aiHits: PhraseHit[];
  aiTotal: number;
  aiKinds: number;
  explainHard: number;
  explainSoft: number;
  filler: PhraseHit[];
  longParagraphs: number[];
  tail: string;
  tailSignals: string[];
  /** 句式层的断章信号（问句收尾/话被打断/人数对不上…），与关键词信号互补 */
  tailPatterns: string[];
  paragraphs: ParagraphInfo[];
}

export function stripHeadings(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((ln) => !ln.trim().startsWith("#"))
    .join("\n");
}

export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n|\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function computeMetrics(raw: string): Metrics {
  const body = stripHeadings(raw);
  let quotedCjkTotal = 0;
  const paragraphs = splitParagraphs(body).map((text, index) => {
    const cjk = countCjk(text);
    const spans = quotedSpans(text);
    const quotedCjk = countCjk(spans.join(""));
    quotedCjkTotal += quotedCjk;
    const dialogRatio = cjk > 0 ? quotedCjk / cjk : 0;
    // 中文网文常见「短引语 + 叙述」：引号占比不到 30%，但确实是对话段。
    // 只靠比例会系统性漏判，所以补两个条件。
    const isDialog =
      dialogRatio >= 0.3 ||
      (quotedCjk >= 5 && DIALOG_CUE.test(text)) ||
      (spans.length >= 2 && quotedCjk >= 6);
    return { index, text, cjk, isDialog, dialogRatio };
  });

  const paraCjk = paragraphs.map((p) => p.cjk);
  const cjk = countCjk(body);
  const sents = body.split(SENT_RE).filter((s) => s.trim().length > 0);
  const sentLens = sents.map((s) => countCjk(s)).filter((n) => n > 0);

  const aiHits = scanPhrases(body, AI_WORDS);
  const aiTotal = aiHits.reduce((s, h) => s + h.count, 0);
  const filler = scanPhrases(body, FILLER);

  const explainHard = scanPhrases(body, EXPLAIN_HARD).reduce((s, h) => s + h.count, 0);
  const explainSoft = scanPhrases(body, EXPLAIN_SOFT).reduce((s, h) => s + h.count, 0);

  const longParagraphs = paragraphs.filter((p) => p.cjk > 120).map((p) => p.index + 1);
  const dialogParagraphs = paragraphs.filter((p) => p.isDialog).length;

  // 章末断章看的是最后 220 字，不是最后 3 段：
  // Kimi 的短对话会把真正的钩子（门被推开 / 现在）挤到第 4 段之后。
  const tailParas = paragraphs.slice(-8).map((p) => p.text);
  const tail = tailParas.join("").slice(-220);
  const tailSignals = HOOK_SIGNALS.filter((h) => tail.includes(h));
  const tailPatterns = HOOK_PATTERNS.filter((p) => p.re.test(tail)).map((p) => p.name);

  return {
    cjk,
    platformChars: countPlatformChars(body),
    paraCount: paragraphs.length,
    avgParaLen: paragraphs.length ? Math.floor(paraCjk.reduce((a, b) => a + b, 0) / paragraphs.length) : 0,
    dialogParagraphs,
    dialogRatio: paragraphs.length ? dialogParagraphs / paragraphs.length : 0,
    dialogCharRatio: cjk > 0 ? quotedCjkTotal / cjk : 0,
    sentCount: sentLens.length,
    avgSentLen: sentLens.length ? Math.floor(sentLens.reduce((a, b) => a + b, 0) / sentLens.length) : 0,
    maxSentLen: sentLens.length ? Math.max(...sentLens) : 0,
    aiHits,
    aiTotal,
    aiKinds: aiHits.length,
    explainHard,
    explainSoft,
    filler,
    longParagraphs,
    tail,
    tailSignals,
    tailPatterns,
    paragraphs,
  };
}

/** 给 UI 用的一行摘要 */
export function summarize(m: Metrics): string {
  return `${m.cjk} 字 · ${m.paraCount} 段 · 对话 ${(m.dialogRatio * 100).toFixed(0)}% · 句均 ${m.avgSentLen} · AI味 ${m.aiTotal}`;
}
