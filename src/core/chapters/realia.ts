/**
 * 名词替换：正文里出现现实世界的品牌 / 平台 / 产品名会让人瞬间出戏，也容易带出真实指向。
 *
 * 策略：**改代称，不删词**。统一换成虚构商标 / 架空国名（华为→玄枢、微信→雁信、淘宝→万宝阁、
 * 中国→华国、日本→樱花国、地球→蓝星…），不做同音字替换（华威、威信那种像错别字，正文里很出戏）。
 * 句子结构、词性、长短都不变，读者一眼就知道是「那种东西」，但不会对上现实公司或国家。
 * 词表外的专名不硬削，交给门禁 27 提醒，人工决定给它配什么代称。
 *
 * 规则来源：数据库表 `term_rule`（/settings/terms 页面可增删改），整库全局生效——
 * 所有作品、所有写作链路（生成落库、手动清洗、压缩、去 AI 味、MCP 工具）都走这里。
 * 表为空时才退回 `realiaData.ts` 的内置默认表。
 *
 * 规则顺序很重要：先长后短、先具体后笼统（「华为手机」先于「华为」），
 * 编译时按 priority 升序；带 g 标志的 RegExp 每次新建，避免 lastIndex 残留。
 */

import { ensureMigrated } from "../db/migrate.ts";
import type { Db } from "../db/driver.ts";
import { BUILTIN_TERMS } from "./realiaData.ts";

export interface TermRuleRow {
  id: number;
  /** null = 全局规则；有值 = 这本书的覆盖规则 */
  projectId: string | null;
  source: string;
  target: string;
  tag: string;
  isRegex: boolean;
  enabled: boolean;
  builtin: boolean;
  priority: number;
}

export interface CompiledTerm {
  id: number | null;
  source: string;
  target: string;
  tag: string;
  isRegex: boolean;
  re: RegExp;
}

export interface TermHit {
  source: string;
  target: string;
  tag: string;
  count: number;
}

/** 把字面量转成正则安全的写法（页面上新增的普通词默认按字面量匹配）。 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileOne(rule: {
  id?: number;
  source: string;
  target: string;
  tag?: string;
  isRegex?: boolean;
}): CompiledTerm | null {
  try {
    const body = rule.isRegex ? rule.source : escapeRegExp(rule.source);
    return {
      id: rule.id ?? null,
      source: rule.source,
      target: rule.target,
      tag: rule.tag ?? "自定义",
      isRegex: Boolean(rule.isRegex),
      re: new RegExp(body, "g"),
    };
  } catch {
    // 正则写坏了就先跳过，不要因为它让整章清洗失败；页面上保存时会先校验
    return null;
  }
}

export function compileTerms(
  rules: { id?: number; source: string; target: string; tag?: string; isRegex?: boolean }[],
): CompiledTerm[] {
  const out: CompiledTerm[] = [];
  for (const r of rules) {
    const c = compileOne(r);
    if (c) out.push(c);
  }
  return out;
}

export function rowsToRules(
  rows: TermRuleRow[],
): { id: number; source: string; target: string; tag: string; isRegex: boolean }[] {
  return rows.map((r) => ({ id: r.id, source: r.source, target: r.target, tag: r.tag, isRegex: r.isRegex }));
}

interface TermDbRow {
  id: number;
  project_id: string | null;
  source: string;
  target: string;
  tag: string | null;
  is_regex: number;
  enabled: number;
  builtin: number;
  priority: number;
}

const cache = new Map<string, { at: number; rules: CompiledTerm[] }>();
/** 5 秒内复用（清洗一章要跑上百次规则，不能每次都查库）；改词表后调用 invalidateTermRules() 立刻生效 */
const CACHE_TTL_MS = 5_000;

export function invalidateTermRules(projectId?: string): void {
  if (projectId === undefined) cache.clear();
  else cache.delete(projectId);
}

/**
 * 生效规则 = 全局规则 + 本书覆盖规则。
 * 覆盖按「原文」对齐：这本书里写了同一条 source，就以本书那行为准（可以改代称，也可以 enabled=0 表示本书不换）。
 */
function loadRules(projectId: string | null, db?: Db): CompiledTerm[] {
  try {
    const conn = db ?? ensureMigrated();
    const rows = conn
      .prepare(
        `SELECT id, project_id, source, target, tag, is_regex, enabled, builtin, priority
           FROM term_rule
          WHERE project_id IS NULL OR project_id = ?
          ORDER BY priority ASC, id ASC`,
      )
      .all(projectId ?? "") as unknown as TermDbRow[];
    if (rows.length > 0) {
      const merged = new Map<string, TermDbRow>();
      for (const r of rows) if (r.project_id == null) merged.set(r.source, r);
      for (const r of rows) if (r.project_id != null) merged.set(r.source, r);
      // 表里以数据为准：用户把所有规则都关掉时，就是「一条也不换」，不能偷偷回退到内置表
      return compileTerms(
        [...merged.values()]
          .filter((r) => r.enabled === 1)
          .sort((a, b) => a.priority - b.priority || a.id - b.id)
          .map((r) => ({ id: r.id, source: r.source, target: r.target, tag: r.tag ?? "自定义", isRegex: r.is_regex === 1 })),
      );
    }
  } catch {
    /* 表还没建好 / 库不可用时退回内置表，别让写作链路挂掉 */
  }
  return compileTerms(BUILTIN_TERMS);
}

/** 当前生效的规则（数据库优先，内置表兜底）。传 projectId 时叠加这本书的覆盖规则。 */
export function termRules(projectId?: string | null, db?: Db): CompiledTerm[] {
  const key = projectId ?? "";
  if (db) return loadRules(projectId ?? null, db);
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.rules;
  const rules = loadRules(projectId ?? null);
  cache.set(key, { at: now, rules });
  return rules;
}

function applyRule(text: string, rule: CompiledTerm): string {
  return rule.isRegex ? text.replace(rule.re, rule.target) : text.replace(rule.re, () => rule.target);
}

/** 把正文里的现实专名换成虚构代称；没有命中就原样返回。projectId 用于叠加这本书的覆盖规则。 */
export function sanitizeRealia(raw: string, projectId?: string | null): string {
  if (!raw) return raw;
  let t = raw;
  for (const r of termRules(projectId)) {
    if (!t) break;
    t = applyRule(t, r);
  }
  return t;
}

/**
 * 统计命中的现实专名（门禁与清洗回显用）。
 * 按「依次替换」的方式计数：前一条规则替换掉的内容不会再被后一条重复计入，
 * 否则「华为手机」会同时命中「手机品牌」与「华为」两条规则算成 2 处。
 */
export function countRealTerms(text: string, projectId?: string | null): { count: number; tags: string[] } {
  const tags = new Set<string>();
  let count = 0;
  let t = text;
  for (const r of termRules(projectId)) {
    const m = t.match(r.re);
    if (!m) continue;
    count += m.length;
    tags.add(r.tag);
    t = applyRule(t, r);
  }
  return { count, tags: [...tags] };
}

/** 试改：返回替换后的文本、逐条命中与总命中数（页面预览用）。 */
export function previewRealia(
  text: string,
  rules: CompiledTerm[] = termRules(),
): { output: string; hits: TermHit[]; count: number } {
  const hits: TermHit[] = [];
  let output = text;
  for (const r of rules) {
    const m = output.match(r.re);
    if (!m) continue;
    hits.push({ source: r.source, target: r.target, tag: r.tag, count: m.length });
    output = applyRule(output, r);
  }
  return { output, hits, count: hits.reduce((n, h) => n + h.count, 0) };
}
