import type { CommercialIntensity } from "../skills/merge.ts";
import { policyOf } from "../skills/merge.ts";
import type { Metrics } from "./metrics.ts";
import { countRealTerms } from "../chapters/realia.ts";
import { countDuplicateParagraphs, countNearDuplicateParagraphs, countRepeatedSentences } from "../chapters/sanitize.ts";

export type GateLevel = "error" | "warn";
export type GateStatus = "pass" | "fail" | "skipped";

export interface GateResult {
  id: number;
  key: string;
  name: string;
  level: GateLevel;
  status: GateStatus;
  /** 实际值（给 UI 显示） */
  value: string;
  /** 期望值（一句话） */
  expected: string;
  detail?: string;
}

export interface GateContext {
  intensity: CommercialIntensity;
  chapterIdx?: number;
  /** 作品 id：名词替换词表按作品取覆盖规则，门禁与清洗必须用同一套 */
  projectId?: string;
  /** 章纲：必达点、钩子类型 */
  outline?: { mustHit?: string[]; hookType?: string; goal?: string; finale?: boolean };
  /** 已登记的专名（人名/地名/组织/物品） */
  knownNames?: string[];
  /** 最近 N 章是否有可见爽点；undefined = 无数据，跳过 */
  recentPayoff?: boolean;
  /** 当前未回收伏笔数；undefined = 无数据，跳过 */
  openForeshadowCount?: number;
  /** 本章目标字数；字数门禁只卡「不少于目标约 10%」，不设上限 */
  targetWords?: number;
  /** 本章正文；规则层核对专名/视角用，不传则对应门禁明确 skip */
  text?: string;
  /** 本章确定性规则冲突（数值算术/物品复得/任务重复/别名/倒计时）；undefined = 未跑规则 */
  ruleIssues?: { type: string; description: string }[];
}

/** 前 100 字里出现这些，视为"进冲突了" */
const CONFLICT_SIGNALS = [
  "踢", "推", "砸", "抓", "拽", "摔", "跑", "冲", "喊", "夺", "挡", "劈", "砍", "刺", "撞", "撕",
  "摁", "掐", "拍", "甩", "砸", "踹", "拖", "勒", "烫", "咬",
  // 人已经进场/被拦住，也是冲突，不是景物开篇
  "身影", "走出", "出现", "拦住", "盯", "回答", "指", "递",
  "血", "尸", "刀", "剑", "火", "响", "碎", "倒", "跪", "疼", "冷", "黑", "死", "伤",
  // 资源/期限压力同样是冲突，不只是打斗
  "药", "费", "欠", "债", "钱", "铜", "银", "催", "逼", "期限", "三天", "只剩", "不够", "没时间",
  "“", "「", "『", "?", "？", "!",
];

/** 纯景物开头的迹象（配合"无冲突信号"才判失败，避免误伤） */
const SCENERY_OPENERS = ["天", "云", "风", "雨", "雪", "阳", "月", "山", "水", "晨", "暮", "夜色", "夕阳"];

/** 最长公共子串长度（只用于 must_hit 模糊匹配，文本量很小） */
function lcsLen(a: string, b: string): number {
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

export function mustHitHit(mustHit: string, text: string): boolean {
  const clean = mustHit.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");
  if (clean.length < 3) return text.includes(clean);
  return lcsLen(clean, text) >= 3;
}

/** 章纲里没在正文落地的必达点（给「重新生成」把要求带进 prompt 用） */
export function missingMustHits(mustHit: string[], text: string): string[] {
  return mustHit.filter((x) => !mustHitHit(x, text));
}

export function evaluateGates(m: Metrics, ctx: GateContext): GateResult[] {
  const policy = policyOf(ctx.intensity);
  const results: GateResult[] = [];

  // 1 字数：卡下限（目标 60%），上限交给门禁 13 与写作期压缩
  const targetWords = ctx.targetWords ?? Math.round((policy.words[0] + policy.words[1]) / 2);
  const floor = Math.max(300, Math.round(targetWords * 0.6));
  results.push({
    id: 1,
    key: "words",
    name: "汉字数",
    level: "error",
    status: m.cjk >= floor ? "pass" : "fail",
    value: `${m.cjk} 字`,
    expected: `不少于目标 ${targetWords} 字的 60%（约 ${floor} 字）`,
  });

  // 13 字数上限：与 budget.ts 同一口径（115% 提醒、135% 判错）
  const softMax = Math.round(targetWords * 1.15);
  const hardMax = Math.round(targetWords * 1.35);
  results.push({
    id: 13,
    key: "wordCeiling",
    name: "字数上限",
    level: m.cjk > hardMax ? "error" : "warn",
    status: m.cjk <= softMax ? "pass" : "fail",
    value: `${m.cjk} 字`,
    expected: `不超过目标 ${targetWords} 字的 115%（约 ${softMax} 字）；超过 135%（约 ${hardMax} 字）将触发压缩或退回`,
  });

  // 14 完整度：结尾没有收束标点，多半是流式截断/生成中断
  const tailPara = m.paragraphs.length ? m.paragraphs[m.paragraphs.length - 1].text.trim() : "";
  const closed = /[。！？…”’」』）)\]】]$/.test(tailPara) || /(完|待续)$/.test(tailPara);
  results.push({
    id: 14,
    key: "complete",
    name: "章节完整度",
    level: "error",
    status: closed ? "pass" : "fail",
    value: closed ? "结尾完整" : `结尾片段：${tailPara.slice(-24)}`,
    expected: "结尾有收束标点（。！？…”」），不是中途截断",
  });

  // 2 前 100 字进冲突
  const head = m.paragraphs.slice(0, 3).map((p) => p.text).join("").slice(0, 100);
  const headHits = CONFLICT_SIGNALS.filter((s) => head.includes(s));
  const sceneryStart = SCENERY_OPENERS.some((s) => head.startsWith(s));
  const openingOk = headHits.length > 0 && !(sceneryStart && headHits.length === 0);
  results.push({
    id: 2,
    key: "opening",
    name: "前 100 字进冲突",
    level: "error",
    status: openingOk ? "pass" : "fail",
    value: headHits.length ? `命中 ${headHits.slice(0, 4).join("")}` : "无冲突信号",
    expected: "出现对话 / 动作 / 异常，禁止景物开篇",
    detail: sceneryStart && headHits.length === 0 ? "疑似景物开篇" : undefined,
  });

  // 3 本章有改变局面的事（依赖章纲）
  const mustHit = ctx.outline?.mustHit ?? [];
  if (mustHit.length === 0) {
    results.push({
      id: 3,
      key: "event",
      name: "改变局面的事",
      level: "warn",
      status: "skipped",
      value: "无章纲",
      expected: "章纲 must_hit 至少命中 1 条",
    });
  } else {
    // must_hit 是「指令句」而不是正文原句（如「长老A必须提到林霄的异常」），
    // 直接 includes 永远匹配不上。这里用最长公共子串做模糊命中：
    // 连续 3 个字以上重合才算命中一条，既容忍改写，又不至于随便蹭到。
    const text = m.paragraphs.map((p) => p.text).join("");
    const hit = mustHit.filter((x) => mustHitHit(x, text));
    results.push({
      id: 3,
      key: "event",
      name: "改变局面的事",
      level: "warn",
      status: hit.length > 0 ? "pass" : "fail",
      value: `${hit.length}/${mustHit.length} 条必达点命中`,
      expected: "至少 1 条",
      detail: hit.length === 0 ? `未命中：${mustHit.slice(0, 3).join("、")}` : undefined,
    });
  }

  // 4 爽点（依赖节拍表）
  if (ctx.recentPayoff === undefined) {
    results.push({
      id: 4,
      key: "payoff",
      name: "爽点",
      level: "warn",
      status: "skipped",
      value: "无节拍数据",
      expected: `最近 ${policy.payoffEvery} 章内有一次可见胜利/打脸/获得`,
    });
  } else {
    results.push({
      id: 4,
      key: "payoff",
      name: "爽点",
      level: "warn",
      status: ctx.recentPayoff ? "pass" : "fail",
      value: ctx.recentPayoff ? `最近 ${policy.payoffEvery} 章内有` : "连续铺垫",
      expected: `每 ${policy.payoffEvery} 章至少一次（${policy.label}）`,
    });
  }

  // 5 章末断章
  const tail = m.tail.slice(-120);
  const tailHits = m.tailSignals;
  // 句式层的信号（问句收尾 / 话被打断 / 人数对不上 / 「只坐了一个人」这类反常细节）：
  // 关键词表漏掉的真断章全靠它兜住，否则好结尾会被判成平收，逼着重新生成反复空转。
  const patternHits = m.tailPatterns ?? [];
  const hasHook = tailHits.length > 0 || patternHits.length > 0;
  results.push({
    id: 5,
    key: "hook",
    name: "章末断章",
    level: "error",
    // 全书最后一章是「收尾」不是「断章」：它本来就把话说完，不能按平收判失败，
    // 否则返修和章末重写会把大结局硬掰成一个新的悬念。
    status: ctx.outline?.finale ? "skipped" : hasHook ? "pass" : "fail",
    value: ctx.outline?.finale ? "大结局章，按收束判定" : hasHook ? `信号：${[...tailHits, ...patternHits].slice(0, 4).join(" ")}` : "平收",
    expected: ctx.outline?.finale ? "大结局要收束主线，不留新悬念" : "最后 100 字有新麻烦 / 新信息 / 半句话",
    detail: ctx.outline?.finale || hasHook ? undefined : `末段：${tail.slice(-40)}`,
  });

  // 6 对话占比
  // 段占比对「短对话多」的文本会虚高（Kimi 实测 65% 段 / 46% 字），
  // 所以段占比或字占比任一落在 30–55% 即算达标；两个字占比都超才判 fail。
  const dr = m.dialogRatio;
  const dcr = m.dialogCharRatio;
  const dialogOk = (dr >= 0.3 && dr <= 0.55) || (dcr >= 0.3 && dcr <= 0.55);
  results.push({
    id: 6,
    key: "dialog",
    name: "对话占比",
    level: "error",
    status: dialogOk ? "pass" : "fail",
    value: `${(dr * 100).toFixed(0)}%（${m.dialogParagraphs}/${m.paraCount} 段）· 字 ${(dcr * 100).toFixed(0)}%`,
    expected: "30%–55%（段或字任一达标）",
  });

  // 7 AI 味
  results.push({
    id: 7,
    key: "ai",
    name: "AI 味",
    level: "error",
    status: m.aiTotal < 8 ? "pass" : "fail",
    value: `${m.aiTotal} 处 / ${m.aiKinds} 种`,
    expected: "< 8 处（最长匹配、不重叠计数）",
    detail: m.aiHits.length ? `高频：${m.aiHits.slice(0, 5).map((h) => `${h.word}×${h.count}`).join(" ")}` : undefined,
  });

  // 8 超长段
  // 120 字以上就判 error 在手机上读确实累，但真人写的网文里 130–200 字的长段很常见：
  // 一本书 40 章全被这条判死，红点就失去意义了。所以只有「一段超过 300 字」
  // 或「8 段以上超长」才算硬伤（error），其余降为提醒（warn）。
  const longestPara = m.paragraphs.reduce((max, p) => (p.cjk > max ? p.cjk : max), 0);
  const longSevere = longestPara > 300 || m.longParagraphs.length >= 8;
  results.push({
    id: 8,
    key: "longPara",
    name: "超长段",
    level: longSevere ? "error" : "warn",
    status: m.longParagraphs.length === 0 ? "pass" : "fail",
    value: m.longParagraphs.length ? `${m.longParagraphs.length} 段 >120 字（最长 ${longestPara} 字）` : "无",
    expected: longSevere ? "单段不要超过 300 字、超长段不要超过 7 段" : "单段 120 字以内（建议项）",
    detail: m.longParagraphs.length ? `第 ${m.longParagraphs.slice(0, 6).join("、")} 段` : undefined,
  });

  // 9 新专名（只能检测显式引入的，属于半自动）
  const introduced = extractIntroducedNames(m);
  if (!ctx.knownNames) {
    results.push({
      id: 9,
      key: "newNames",
      name: "新专名",
      level: "error",
      status: introduced.length <= 3 ? "pass" : "fail",
      value: introduced.length ? `${introduced.length} 个：${introduced.slice(0, 5).join("、")}` : "无可识别新名",
      expected: "本章 ≤3 个（仅统计显式引入：名叫/叫做/《》)",
      detail: "未提供已登记专名表，仅做粗判",
    });
  } else {
    const fresh = introduced.filter((n) => !ctx.knownNames!.includes(n));
    results.push({
      id: 9,
      key: "newNames",
      name: "新专名",
      level: "error",
      status: fresh.length <= 3 ? "pass" : "fail",
      value: fresh.length ? `${fresh.length} 个：${fresh.slice(0, 5).join("、")}` : "无新增",
      expected: "本章 ≤3 个",
      detail: fresh.length > 3 ? "名词堆太多，读者记不住" : undefined,
    });
  }

  // 10 一致性：优先用确定性规则（数值算术/物品/任务/别名/倒计时），没有规则数据时退回专名核对
  {
    const names = (ctx.knownNames ?? []).filter((n) => n.length >= 2);
    const rules = ctx.ruleIssues;
    if (rules && rules.length > 0) {
      results.push({
        id: 10,
        key: "consistency",
        name: "设定一致性",
        level: "error",
        status: "fail",
        value: `${rules.length} 处规则冲突`,
        expected: "数值 / 物品 / 任务 / 时间线与已写正文一致",
        detail: rules
          .slice(0, 3)
          .map((r) => `${r.type}：${r.description}`)
          .join("；"),
      });
    } else if (!ctx.text || names.length === 0) {
      results.push({
        id: 10,
        key: "consistency",
        name: "设定一致性",
        level: "warn",
        status: "skipped",
        value: names.length === 0 ? "无登记专名" : "无正文",
        expected: "境界 / 关系 / 时间与已写正文一致",
      });
    } else {
      const seen = names.filter((n) => ctx.text!.includes(n));
      const pass = seen.length > 0;
      results.push({
        id: 10,
        key: "consistency",
        name: "设定一致性",
        level: "warn",
        status: pass ? "pass" : "fail",
        value: pass
          ? `出现 ${seen.length}/${names.length} 个已登记专名`
          : "正文没有出现任何已登记专名",
        expected: "人名/地名/组织名沿用登记表",
        detail: pass
          ? rules
            ? "规则自检未发现数值/物品/任务冲突"
            : undefined
          : "可能是新名字顶替了旧名字，或整章跑题；语义级一致性仍由检测页核对",
      });
    }
  }

  // 11 视角：只抓明确的多镜头切换词；无法判断时不硬判
  {
    const text = ctx.text ?? "";
    const switches = text.match(/与此同时|另一边|而在此时|镜头一转|换个角度|与此同时的另一边/g)?.length ?? 0;
    if (!text) {
      results.push({
        id: 11,
        key: "pov",
        name: "单一视角",
        level: "warn",
        status: "skipped",
        value: "无正文",
        expected: "全章单一视角，不中途跳",
      });
    } else {
      results.push({
        id: 11,
        key: "pov",
        name: "单一视角",
        level: "warn",
        status: switches >= 2 ? "fail" : "pass",
        value: switches >= 2 ? `检出 ${switches} 处切换镜头` : "未检出多镜头切换",
        expected: "全章单一视角，不中途跳",
        detail: switches >= 2 ? "同一章内多次「与此同时/另一边」，视角在跳" : undefined,
      });
    }
  }

  // 12 伏笔并发
  if (ctx.openForeshadowCount === undefined) {
    results.push({
      id: 12,
      key: "foreshadow",
      name: "伏笔并发",
      level: "warn",
      status: "skipped",
      value: "无台账数据",
      expected: "同时未解 ≤3",
    });
  } else {
    results.push({
      id: 12,
      key: "foreshadow",
      name: "伏笔并发",
      level: "warn",
      status: ctx.openForeshadowCount <= 3 ? "pass" : "fail",
      value: `未解 ${ctx.openForeshadowCount} 条`,
      expected: "≤3 条（小钩子 3 章内收，中钩子一卷内收）",
      detail: ctx.openForeshadowCount > 3 ? "开太多收不回来，本章必须收一条" : undefined,
    });
  }

  // 26 复读：同一段/同一句重复出现。正常路径下正文进门前已被 sanitize 清洗过，
  //    这里仍有重复，说明清洗漏网（短行面板、近似改写的复读段），必须退回重写。
  //    逐字重复或近似重复 ≥3 段判 error；近似 1–2 段只告警（可能是刻意重复的修辞）。
  {
    const text = ctx.text ?? "";
    if (!text) {
      results.push({
        id: 26,
        key: "repeat",
        name: "复读",
        level: "error",
        status: "skipped",
        value: "无正文",
        expected: "同一段/同一句全章只出现一次",
      });
    } else {
      const exact = countDuplicateParagraphs(text);
      const near = countNearDuplicateParagraphs(text);
      const dup = exact + near;
      const total = Math.max(1, m.paraCount);
      // 句子层的「半段复读」：段落近似去重抓不到（2 句里重 1 句 Jaccard 只有 0.33），
      // 这种拼接损伤按多出来的字数算，超过本章 4%（且 ≥40 字）视为必须重写。
      const sentExtra = countRepeatedSentences(text);
      const sentSevere = sentExtra >= Math.max(40, Math.round(m.cjk * 0.04));
      const severe = exact > 0 || near >= 3 || sentSevere;
      results.push({
        id: 26,
        key: "repeat",
        name: "复读",
        level: severe ? "error" : "warn",
        status: dup === 0 && sentExtra === 0 ? "pass" : "fail",
        value:
          dup === 0 && sentExtra === 0
            ? "无重复段"
            : `重复 ${dup} 段（逐字 ${exact} / 近似 ${near}，占 ${((dup / total) * 100).toFixed(0)}%）` +
              (sentExtra > 0 ? `；重复句 ${sentExtra} 字` : ""),
        expected: "同一段/同一句话全章只出现一次（逐字、近似、跨段重复句都算）",
        detail: dup > 0 ? "模型复读或续写拼接留下的重复，整章退回重写比修补稳" : undefined,
      });
    }
  }

  // 27. 现实专名：品牌/平台/产品名会让人瞬间出戏，清洗环节会替换，这里做兜底
  if (ctx.text) {
    const real = countRealTerms(ctx.text, ctx.projectId);
    results.push({
      id: 27,
      key: "realia",
      name: "现实专名",
      level: real.count >= 4 ? "error" : "warn",
      status: real.count === 0 ? "pass" : "fail",
      value: real.count === 0 ? "没有现实品牌名" : `现实专名 ${real.count} 处（${real.tags.join("、")}）`,
      expected: "不写手机品牌、聊天软件、购物/短视频平台、汽车品牌等现实专名，改写成架空代称（不用同音字）",
      detail: real.count > 0 ? "清洗阶段会按词表换成代称（华为→玄枢、微信→雁信、中国→华国…）；模型侧应直接避免" : undefined,
    });
  }

  return results;
}

function extractIntroducedNames(m: Metrics): string[] {
  const text = m.paragraphs.map((p) => p.text).join("\n");
  const names = new Set<string>();
  const patterns = [/名叫([\u4e00-\u9fa5]{2,4})/g, /叫做([\u4e00-\u9fa5]{2,4})/g, /唤作([\u4e00-\u9fa5]{2,4})/g, /《([^》]{2,12})》/g];
  for (const re of patterns) {
    re.lastIndex = 0;
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(text)) !== null) names.add(mm[1]);
  }
  return [...names];
}

export interface GateVerdict {
  verdict: "pass" | "warn" | "fail";
  errors: GateResult[];
  warns: GateResult[];
  results: GateResult[];
}

export function judge(results: GateResult[]): GateVerdict {
  const errors = results.filter((r) => r.level === "error" && r.status === "fail");
  const warns = results.filter((r) => r.level === "warn" && r.status === "fail");
  return {
    verdict: errors.length ? "fail" : warns.length ? "warn" : "pass",
    errors,
    warns,
    results,
  };
}
