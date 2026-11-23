import { z } from "zod";
import { itemStatusSchema } from "../schema/tolerant.ts";
import type { Db } from "../db/driver.ts";
import { tx } from "../db/tx.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now, ulid } from "../util/id.ts";

/**
 * 大纲期设定契约：总纲（book）/ 卷纲（volume）/ 章纲（chapter）在生成时
 * 就写死数值、物品、阶位、时间线，并在落库前做确定性校验。
 *
 * 目的：把「牛头不对马嘴」挡在正文之前，而不是写完再靠检测兜底。
 */

const optNum = z.preprocess((v) => (v === null ? undefined : v), z.number().optional());
const optInt = z.preprocess((v) => (v === null ? undefined : v), z.number().int().optional());
const optStr = (max: number) =>
  z.preprocess((v) => (v === null ? undefined : v), z.string().max(max).optional());
const optBool = z.preprocess((v) => (v === null ? undefined : v), z.boolean().optional());

export const bookContractSchema = z.object({
  metrics: z
    .array(
      z.object({
        name: z.string().min(1).max(20),
        unit: optStr(8),
        start: z.number(),
        min: optNum,
        max: optNum,
        recoverable: optBool,
      }),
    )
    .max(8),
  powerLadder: z.array(z.string().min(1).max(20)).max(12),
  keyItems: z.array(z.object({ name: z.string().min(1).max(20), initial: optStr(60) })).max(12),
  timeFrame: z
    .object({ countdown: z.object({ name: z.string().max(20), start: z.number(), unit: optStr(6) }).optional() })
    .optional(),
  names: z.object({
    protagonist: z.string().min(1).max(20),
    aliases: z.array(z.string().min(1).max(20)).max(4).optional(),
  }),
  /** 全书登场人物：名字/角色/别名，正文只能使用登记过的名字 */
  people: z
    .array(
      z.object({
        name: z.string().min(1).max(20),
        role: optStr(30),
        aliases: z.array(z.string().min(1).max(20)).max(4).optional(),
      }),
    )
    .max(16)
    .optional(),
  /** 贯穿全书的任务/悬赏：key 唯一，正文结算时对账 */
  tasks: z
    .array(
      z.object({
        key: z.string().min(2).max(30),
        goal: z.string().min(2).max(120),
        steps: optNum,
        doneWhen: optStr(80),
      }),
    )
    .max(8)
    .optional(),
});

export type BookContract = z.infer<typeof bookContractSchema>;

export const ITEM_CHANGES = ["gain", "lose", "use", "destroy", "repair", "keep"] as const;
export type ItemChange = (typeof ITEM_CHANGES)[number];

/**
 * 模型经常自己发挥成 keep / maintain / 持有 这类说法，直接删掉会让整卷卷纲报废。
 * 这里把常见同义写法收敛到枚举上，认不出来的才算错。
 */
const ITEM_CHANGE_ALIASES: Record<string, ItemChange> = {
  gain: "gain", get: "gain", got: "gain", obtain: "gain", obtained: "gain", acquire: "gain", acquired: "gain", pickup: "gain",
  获得: "gain", 得到: "gain", 拾取: "gain", 取得: "gain", 收取: "gain",
  lose: "lose", lost: "lose", loss: "lose", 失去: "lose", 丢失: "lose", 失手: "lose", 流失: "lose",
  use: "use", used: "use", consume: "use", consumed: "use", 使用: "use", 消耗: "use", 动用: "use", 用掉: "use",
  destroy: "destroy", destroyed: "destroy", break: "destroy", broken: "destroy", 销毁: "destroy", 损毁: "destroy", 毁掉: "destroy",
  repair: "repair", repaired: "repair", fix: "repair", fixed: "repair", restore: "repair", restored: "repair", 修复: "repair", 修好: "repair",
  keep: "keep", kept: "keep", hold: "keep", held: "keep", retain: "keep", retained: "keep", maintain: "keep", maintained: "keep",
  unchanged: "keep", none: "keep", 不变: "keep", 保留: "keep", 持有: "keep", 维持: "keep",
};

export const itemChangeSchema = z.string().transform((raw, ctx) => {
  const key = raw.trim().toLowerCase();
  const hit = ITEM_CHANGE_ALIASES[key];
  if (!hit) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `物品变化只接受 ${ITEM_CHANGES.join(" / ")}，收到「${raw}」`,
    });
    return z.NEVER;
  }
  return hit;
});

export const volumeContractSchema = z.object({
  numbers: z
    .array(
      z.object({
        metric: z.string().min(1).max(12),
        start: z.number(),
        end: z.number(),
        income: z.array(z.object({ chapter: z.number().int().min(1), amount: z.number(), why: optStr(40) })).max(12).optional(),
        spends: z.array(z.object({ chapter: z.number().int().min(1), amount: z.number(), why: optStr(40) })).max(12).optional(),
      }),
    )
    .max(8),
  items: z
    .array(
      z.object({
        name: z.string().min(1).max(20),
        change: itemChangeSchema,
        chapter: z.number().int().min(1),
      }),
    )
    .max(12)
    .optional(),
  rank: z.object({ start: z.string().max(20), end: z.string().max(20), breakthroughAt: optInt }).optional(),
  countdown: z.object({ start: optNum, end: optNum }).optional(),
});

export type VolumeContract = z.infer<typeof volumeContractSchema>;

export const chapterContractSchema = z.object({
  numbersAfter: z.array(z.object({ metric: z.string().min(1).max(20), value: z.number() })).max(8),
  itemsAfter: z
    .array(z.object({ name: z.string().min(1).max(30), status: itemStatusSchema, holder: optStr(20) }))
    .max(12)
    .optional(),
  rankAfter: optStr(20),
  locationAfter: optStr(40),
  timeLeftAfter: z.array(z.object({ what: z.string().max(20), at: z.union([z.number(), z.string().max(20)]) })).max(3).optional(),
  /** 本章推进/结算的任务：done 必须在正文里写出结算动作 */
  taskProgress: z
    .array(
      z.object({
        key: z.string().min(2).max(30),
        status: z.enum(["open", "done", "failed"]),
        note: optStr(60),
      }),
    )
    .max(8)
    .optional(),
  advances: optStr(120),
});

export type ChapterContract = z.infer<typeof chapterContractSchema>;
export type ContractScope = "book" | "volume" | "chapter";
export type ContractStatus = "ok" | "error" | "stale";

export interface ContractRow<T> {
  projectId: string;
  scope: ContractScope;
  refIdx: number;
  value: T;
  status: ContractStatus;
  errors: string[];
  updatedAt: number;
}

type AnyContract = BookContract | VolumeContract | ChapterContract;

function tableReady(db: Db): boolean {
  const row = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='outline_contract'`).get();
  return Boolean(row);
}

export function getContract<T extends AnyContract>(projectId: string, scope: ContractScope, refIdx: number, db: Db): ContractRow<T> | null {
  if (!tableReady(db)) return null;
  const row = db
    .prepare(`SELECT contract_json, status, errors_json, updated_at FROM outline_contract WHERE project_id = ? AND scope = ? AND ref_idx = ?`)
    .get(projectId, scope, refIdx) as unknown as
    | { contract_json: string; status: ContractStatus; errors_json: string; updated_at: number }
    | undefined;
  if (!row) return null;
  let value: T;
  let errors: string[] = [];
  try {
    value = JSON.parse(row.contract_json) as T;
  } catch {
    return null;
  }
  try {
    errors = JSON.parse(row.errors_json) as string[];
  } catch {
    errors = [];
  }
  return { projectId, scope, refIdx, value, status: row.status, errors, updatedAt: row.updated_at };
}

export function saveContract(
  projectId: string,
  scope: ContractScope,
  refIdx: number,
  contract: AnyContract,
  errors: string[],
  db: Db,
): void {
  const t = now();
  db.prepare(
    `INSERT INTO outline_contract (id, project_id, scope, ref_idx, contract_json, status, errors_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, scope, ref_idx) DO UPDATE SET
       contract_json = excluded.contract_json, status = excluded.status,
       errors_json = excluded.errors_json, updated_at = excluded.updated_at`,
  ).run(ulid(), projectId, scope, refIdx, JSON.stringify(contract), errors.length ? "error" : "ok", JSON.stringify(errors), t, t);
}

export function markContractStale(projectId: string, scope: ContractScope, fromRef: number, db: Db): void {
  if (!tableReady(db)) return;
  db.prepare(`UPDATE outline_contract SET status = 'stale', updated_at = ? WHERE project_id = ? AND scope = ? AND ref_idx >= ?`).run(
    now(),
    projectId,
    scope,
    fromRef,
  );
}

/** 从文本里抓数字（含千分位与小数）；不解析中文数字。 */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  const re = /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?/g;
  for (const m of text.matchAll(re)) {
    const v = Number(m[0].replace(/,/g, ""));
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

const CHANGE_WORDS = /收[入到]|得到|获得|奖励|进账|赚|领取|返还|退回|扣除|消耗|花费|支出|支付|付出|损失|失去|买|卖|兑换|充值|补偿|罚/;
const RESET_WORDS = /重置|刷新|重新计时|重新开始|续命|清零|恢复|补满/;

/** 倒计时的身份：去掉「倒计时/剩余时间」这类后缀与标点，只留下真正的名字。
 *  一个故事里常同时跑着两三个倒计时（隐藏任务 72 小时、联盟介入 24 小时），
 *  名字不同的本来就不该放在一起比大小。 */
function countdownKey(what: string): string {
  return what
    .replace(/倒计时|剩余时间|剩余|时限|期限|截止时间|时间/g, "")
    .replace(/[\s「」『』（）()【】·:：,，、。.!！?？"']/g, "")
    .toLowerCase();
}

function sameCountdown(a: string, b: string): boolean {
  const ka = countdownKey(a);
  const kb = countdownKey(b);
  if (!ka || !kb) return true; // 没有名字时保守地当作同一个
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}
// 一处定义、两处使用：拉直（reconcile）与校验（validate）必须认同一批词，
// 否则会出现「拉直时算合法拿回、校验时又说没写怎么拿回」的自相矛盾。
export const RECOVER_WORDS =
  /拿回|取回|找回|捡回|修复|修好|赎|归还|重新获得|获得|得到|捡到|买到|重铸|再得|夺回/;
const REACQUIRE_WORDS = RECOVER_WORDS;
const DOWNGRADE_WORDS = /跌落|降级|跌回|打落|废去|剥夺/;

function textOf(item: { goal: string; scenes: string[]; conflict: string; infoGain: string; mustHit: string[]; hookText?: string; advances?: string }): string {
  return [item.goal, ...item.scenes, item.conflict, item.infoGain, ...item.mustHit, item.hookText ?? "", item.advances ?? ""].join(" ");
}

function toSeconds(v: number | string): number | null {
  if (typeof v === "number") return v;
  const m = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(v.trim());
  if (!m) return null;
  if (m[3] != null) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number(m[1]) * 60 + Number(m[2]);
}

// ---------------------------------------------------------------- book

export function validateBookContract(
  c: BookContract,
  ctx: { title: string; protagonistName: string | null; worldDigest: string | null },
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const m of c.metrics) {
    if (seen.has(m.name)) errors.push(`数值指标「${m.name}」重复`);
    seen.add(m.name);
    if (m.min != null && m.start < m.min) errors.push(`「${m.name}」初始值 ${m.start} 低于下限 ${m.min}`);
    if (m.max != null && m.start > m.max) errors.push(`「${m.name}」初始值 ${m.start} 高于上限 ${m.max}`);
    if (m.max != null && m.min != null && m.max <= m.min) errors.push(`「${m.name}」上限必须大于下限`);
  }
  if (c.powerLadder.length < 2) errors.push("力量/阶位阶梯至少要有 2 级");
  const ladder = new Set<string>();
  for (const r of c.powerLadder) {
    if (ladder.has(r)) errors.push(`阶位「${r}」在阶梯里重复`);
    ladder.add(r);
  }
  const items = new Set<string>();
  for (const it of c.keyItems) {
    if (items.has(it.name)) errors.push(`关键物品「${it.name}」重复`);
    items.add(it.name);
  }
  if (ctx.protagonistName && c.names.protagonist !== ctx.protagonistName) {
    errors.push(`契约主角名「${c.names.protagonist}」与设定「${ctx.protagonistName}」不一致`);
  }
  if (c.timeFrame?.countdown && c.timeFrame.countdown.start <= 0) {
    errors.push("倒计时初始值必须为正");
  }
  if (ctx.worldDigest && c.powerLadder.length > 0) {
    const hit = c.powerLadder.some((r) => ctx.worldDigest!.includes(r));
    if (!hit) errors.push("阶位阶梯里的名称没有出现在世界设定里，可能自造体系");
  }
  return errors;
}

export function renderBookContract(c: BookContract | null): string {
  if (!c) return "";
  const lines: string[] = ["【全书设定契约 · 生成时必须遵守】"];
  if (c.metrics.length) {
    lines.push(
      "数值：" +
        c.metrics
          .map((m) => `${m.name} 初始 ${m.start}${m.unit ? m.unit : ""}${m.min != null || m.max != null ? `（范围 ${m.min ?? "-∞"}~${m.max ?? "+∞"}）` : ""}`)
          .join("；"),
    );
  }
  if (c.powerLadder.length) lines.push(`阶位阶梯（由低到高）：${c.powerLadder.join(" → ")}`);
  if (c.keyItems.length) lines.push(`关键物品：${c.keyItems.map((i) => `${i.name}${i.initial ? `（${i.initial}）` : ""}`).join("、")}`);
  if (c.timeFrame?.countdown) lines.push(`倒计时：${c.timeFrame.countdown.name}，初始 ${c.timeFrame.countdown.start}${c.timeFrame.countdown.unit ?? ""}`);
  lines.push(`主角固定名：${c.names.protagonist}${c.names.aliases?.length ? `（别名：${c.names.aliases.join("、")}）` : ""}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- volume

export function validateVolumeContract(
  vc: VolumeContract,
  vol: { idx: number; fromChapter: number; toChapter: number },
  book: BookContract | null,
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const n of vc.numbers) {
    if (seen.has(n.metric)) errors.push(`数值「${n.metric}」在本卷重复声明`);
    seen.add(n.metric);
    const income = (n.income ?? []).reduce((s, x) => s + x.amount, 0);
    const spend = (n.spends ?? []).reduce((s, x) => s + x.amount, 0);
    if (Math.abs(n.start + income - spend - n.end) > 0.001) {
      errors.push(`「${n.metric}」卷内收支不平：${n.start} + ${income} - ${spend} ≠ ${n.end}`);
    }
    for (const x of [...(n.income ?? []), ...(n.spends ?? [])]) {
      if (x.chapter < vol.fromChapter || x.chapter > vol.toChapter) {
        errors.push(`「${n.metric}」的收支章 ${x.chapter} 超出本卷 ${vol.fromChapter}–${vol.toChapter}`);
      }
    }
  }
  if (book && vol.idx === 1) {
    for (const n of vc.numbers) {
      const bm = book.metrics.find((m) => m.name === n.metric);
      if (bm && Math.abs(bm.start - n.start) > 0.001) {
        errors.push(`第一卷「${n.metric}」起点 ${n.start} 与全书初始值 ${bm.start} 不一致`);
      }
    }
  }
  if (vc.countdown?.start != null && vc.countdown?.end != null && vc.countdown.end > vc.countdown.start) {
    errors.push(`倒计时卷末 ${vc.countdown.end} 大于卷初 ${vc.countdown.start}（除非声明重置）`);
  }
  if (book && vc.rank) {
    const si = book.powerLadder.indexOf(vc.rank.start);
    const ei = book.powerLadder.indexOf(vc.rank.end);
    if (si < 0 || ei < 0) errors.push(`卷纲阶位「${vc.rank.start}/${vc.rank.end}」不在全书阶梯里`);
    else if (ei < si) errors.push(`卷纲阶位从 ${vc.rank.start} 退到 ${vc.rank.end}`);
  }
  for (const it of vc.items ?? []) {
    if (it.chapter < vol.fromChapter || it.chapter > vol.toChapter) {
      errors.push(`物品「${it.name}」变化章 ${it.chapter} 超出本卷范围`);
    }
  }
  return errors;
}

export function renderVolumeContract(vc: VolumeContract | null, volIdx: number): string {
  if (!vc) return "";
  const lines: string[] = [`【第 ${volIdx} 卷设定契约 · 章纲必须落在区间内】`];
  for (const n of vc.numbers) {
    lines.push(
      `${n.metric}：${n.start} → ${n.end}` +
        ((n.income ?? []).length ? `；收入 ${n.income!.map((x) => `第${x.chapter}章+${x.amount}`).join("、")}` : "") +
        ((n.spends ?? []).length ? `；支出 ${n.spends!.map((x) => `第${x.chapter}章-${x.amount}`).join("、")}` : ""),
    );
  }
  if (vc.items?.length) lines.push(`物品变化：${vc.items.map((i) => `第${i.chapter}章 ${i.name} ${i.change}`).join("；")}`);
  if (vc.rank) lines.push(`阶位：${vc.rank.start} → ${vc.rank.end}${vc.rank.breakthroughAt ? `（第 ${vc.rank.breakthroughAt} 章突破）` : ""}`);
  if (vc.countdown?.start != null) lines.push(`倒计时：${vc.countdown.start} → ${vc.countdown.end}`);
  return lines.join("\n");
}

/**
 * 上一卷卷末状态：下一卷的起点必须接在这里，否则数值会凭空跳变。
 * 写卷纲时喂给模型，校验时用来核对跨卷接续。
 */
export function renderVolumeContractEnd(vc: VolumeContract | null, volIdx: number): string {
  if (!vc) return "";
  const lines: string[] = [`【第 ${volIdx} 卷卷末状态 · 本卷起点必须从这里接上】`];
  for (const n of vc.numbers) lines.push(`${n.metric}：卷末 ${n.end}`);
  if (vc.items?.length) {
    lines.push(`物品：${vc.items.map((i) => `${i.name}（第 ${i.chapter} 章 ${i.change}）`).join("、")}`);
  }
  if (vc.rank) lines.push(`阶位：卷末 ${vc.rank.end}`);
  if (vc.countdown?.end != null) lines.push(`倒计时：卷末 ${vc.countdown.end}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- chapter

export interface ChapterContractInput extends ChapterContract {
  chapterIdx: number;
  goal: string;
  scenes: string[];
  conflict: string;
  infoGain: string;
  mustHit: string[];
  hookText?: string;
}

// ------------------------------------------------- 章纲数值对账

/** 文本里有没有「花钱/进账/扣除」这类说法：有就说明作者写过收支，数值可以按模型写的走。 */
export function mentionsChange(text: string): boolean {
  return numbersIn(text).length > 0 || CHANGE_WORDS.test(text);
}

/** 本卷每一章的数值收支计划（来自卷纲 resourcePlan 的 income/spends）。 */
export function chapterPlanOf(
  volume: VolumeContract | null,
): Map<number, { metric: string; amount: number; why?: string }[]> {
  const plan = new Map<number, { metric: string; amount: number; why?: string }[]>();
  for (const n of volume?.numbers ?? []) {
    for (const x of n.income ?? []) {
      const list = plan.get(x.chapter) ?? [];
      list.push({ metric: n.metric, amount: Math.abs(x.amount), why: x.why });
      plan.set(x.chapter, list);
    }
    for (const x of n.spends ?? []) {
      const list = plan.get(x.chapter) ?? [];
      list.push({ metric: n.metric, amount: -Math.abs(x.amount), why: x.why });
      plan.set(x.chapter, list);
    }
  }
  return plan;
}

/** 给章纲提示词看的「哪一章该动数值」清单：模型只需要在这些章写收支。 */
export function renderChapterPlan(
  volume: VolumeContract | null,
  from: number,
  to: number,
): string {
  const plan = chapterPlanOf(volume);
  const lines: string[] = [];
  const chapters = [...plan.keys()].filter((c) => c >= from && c <= to).sort((a, b) => a - b);
  for (const c of chapters) {
    const list = plan.get(c)!;
    lines.push(
      `第 ${c} 章：` +
        list
          .map((d) => `${d.metric} ${d.amount >= 0 ? "+" : ""}${d.amount}${d.why ? `（${d.why}）` : ""}`)
          .join("、"),
    );
  }
  const items = (volume?.items ?? []).filter((i) => i.chapter >= from && i.chapter <= to);
  for (const i of items) lines.push(`第 ${i.chapter} 章：物品「${i.name}」${i.change}`);
  if (lines.length === 0) return "";
  return [
    "【本卷收支计划 · 数值只能在这些章变动】",
    ...lines.map((l) => `- ${l}`),
    "没列到的章：numbersAfter 里的数值必须与上一章相同，不要凭空加减；要写收支就必须在这一章的 mustHit/scenes 里写清来源。",
  ].join("\n");
}

const ITEM_STATUS_OF_CHANGE: Record<string, string> = {
  gain: "held",
  repair: "held",
  keep: "held",
  lose: "lost",
  use: "used",
  destroy: "destroyed",
};


/**
 * 章纲数值对账：模型常凭空加减数值、或把用掉的东西又写成「持有」。
 * 卷纲已经有确定的收支计划，所以这里按计划把章纲里的数值链拉直：
 * - 计划里这一章没有收支 → 该指标必须等于上一章值，改回计划值；
 * - 计划里有收支 → 该章必须带上这个指标，缺了就补上计划值；
 * - 物品：计划没写拿回/修复，就不能从 used/destroyed 变回 held。
 * 作者真写了收支（文本里出现数字或收支词）时以模型为准，只把链条接到新值上。
 */
export function reconcileChapterStates(
  items: ChapterContractInput[],
  opts: {
    volume: VolumeContract | null;
    prev: ChapterContract | null;
    from: number;
    to: number;
    /** 全书契约：只用来把数值夹进上下限（例如积分不能为负、怨气消散度不超过 100）。 */
    book?: BookContract | null;
  },
): { items: ChapterContractInput[]; notes: string[] } {
  const notes: string[] = [];
  const plan = chapterPlanOf(opts.volume);
  const sorted = [...items].sort((a, b) => a.chapterIdx - b.chapterIdx);
  const chain = new Map<string, number>();
  for (const n of opts.volume?.numbers ?? []) chain.set(n.metric, n.start);
  for (const n of opts.prev?.numbersAfter ?? []) chain.set(n.metric, n.value);
  const statuses = new Map<string, string>();
  for (const i of opts.prev?.itemsAfter ?? []) statuses.set(i.name, i.status);
  for (const i of opts.volume?.items ?? []) {
    if (i.chapter < opts.from) statuses.set(i.name, ITEM_STATUS_OF_CHANGE[i.change] ?? "held");
  }

  const out: ChapterContractInput[] = sorted.map((c) => {
    const text = textOf(c);
    const deltas = plan.get(c.chapterIdx) ?? [];
    for (const d of deltas) chain.set(d.metric, (chain.get(d.metric) ?? 0) + d.amount);
    for (const i of opts.volume?.items ?? []) {
      if (i.chapter === c.chapterIdx) statuses.set(i.name, ITEM_STATUS_OF_CHANGE[i.change] ?? "held");
    }

    const numbersAfter = [...(c.numbersAfter ?? [])];
    for (let idx = 0; idx < numbersAfter.length; idx++) {
      const n = numbersAfter[idx]!;
      const expected = chain.get(n.metric);
      if (expected == null) continue;
      if (Math.abs(n.value - expected) < 0.001) continue;
      if (mentionsChange(text)) {
        // 作者在正文里写了收支，认可他的数值，后面的章从这里接着走
        chain.set(n.metric, n.value);
        continue;
      }
      notes.push(
        `第${c.chapterIdx}章：${n.metric} ${n.value} 与卷纲收支计划不符，已按计划改成 ${expected}`,
      );
      numbersAfter[idx] = { ...n, value: expected };
    }
    // 计划要求这一章动、但模型没写这个指标 → 补上，否则下一章起点会跳
    for (const d of deltas) {
      if (numbersAfter.some((n) => n.metric === d.metric)) continue;
      const value = chain.get(d.metric);
      if (value == null) continue;
      numbersAfter.push({ metric: d.metric, value });
      notes.push(`第${c.chapterIdx}章：补齐 ${d.metric} = ${value}（卷纲收支计划里这一章有变动）`);
    }

    // 夹进全书上下限：模型会把「积分」写到 -100、「怨气消散度」写到 125，
    // 这些是硬边界（负分/超上限读者一眼看出错），按全书契约夹回去。
    for (let idx = 0; idx < numbersAfter.length; idx++) {
      const n = numbersAfter[idx]!;
      const bm = opts.book?.metrics.find((m) => m.name === n.metric);
      if (!bm) continue;
      let value = n.value;
      if (bm.min != null && value < bm.min) value = bm.min;
      if (bm.max != null && value > bm.max) value = bm.max;
      if (value === n.value) continue;
      notes.push(`第${c.chapterIdx}章：${n.metric} ${n.value} 超出全书上下限，已夹到 ${value}`);
      numbersAfter[idx] = { ...n, value };
      chain.set(n.metric, value);
    }

    const itemsAfter = [...(c.itemsAfter ?? [])];
    for (let idx = 0; idx < itemsAfter.length; idx++) {
      const it = itemsAfter[idx]!;
      const expected = statuses.get(it.name);
      if (!expected || expected === it.status) continue;
      // 模型写「持有」而计划是 used/destroyed：只有本章写了拿回/修好，才算合法找回。
      const recovering = it.status === "held" && expected !== "held" && RECOVER_WORDS.test(text);
      if (recovering) {
        statuses.set(it.name, "held");
        continue;
      }
      notes.push(
        `第${c.chapterIdx}章：物品「${it.name}」${it.status} 与卷纲计划（${expected}）不符，已改回 ${expected}`,
      );
      itemsAfter[idx] = { ...it, status: expected as typeof it.status };
      statuses.set(it.name, expected);
    }
    for (const [name, status] of statuses) {
      if (itemsAfter.some((i) => i.name === name)) continue;
      const planChange = (opts.volume?.items ?? []).find((i) => i.name === name && i.chapter === c.chapterIdx);
      if (!planChange) continue;
      itemsAfter.push({ name, status: status as never });
    }

    return { ...c, numbersAfter, ...(itemsAfter.length ? { itemsAfter } : {}) };
  });

  return { items: out, notes };
}

export function validateChapterContracts(
  items: ChapterContractInput[],
  opts: {
    book: BookContract | null;
    volume: VolumeContract | null;
    volumeRange: { fromChapter: number; toChapter: number };
    prev: ChapterContract | null;
  },
): string[] {
  const errors: string[] = [];
  const sorted = [...items].sort((a, b) => a.chapterIdx - b.chapterIdx);
  let prevNum = new Map<string, number>();
  if (opts.prev) for (const n of opts.prev.numbersAfter) prevNum.set(n.metric, n.value);
  let prevItems = new Map<string, string>();
  if (opts.prev?.itemsAfter) for (const i of opts.prev.itemsAfter) prevItems.set(i.name, i.status);
  let prevRank = opts.prev?.rankAfter ?? null;

  for (const c of sorted) {
    const text = textOf(c);
    const nums = new Set<number>();
    for (const n of c.numbersAfter) {
      nums.add(n.value);
      const bm = opts.book?.metrics.find((m) => m.name === n.metric);
      // 卷纲里声明的指标（例如「现实世界锚点倒计时」这种只在某几卷里走的计时器）也算合法，
      // 不必强求它出现在全书契约的 metrics 里。
      const inVolume = opts.volume?.numbers.some((v) => v.metric === n.metric);
      if (opts.book && !bm && !inVolume) errors.push(`第${c.chapterIdx}章：数值「${n.metric}」不在全书契约里`);
      if (bm?.min != null && n.value < bm.min) errors.push(`第${c.chapterIdx}章：${n.metric} ${n.value} 低于下限 ${bm.min}`);
      if (bm?.max != null && n.value > bm.max) errors.push(`第${c.chapterIdx}章：${n.metric} ${n.value} 高于上限 ${bm.max}`);
      const vc = opts.volume?.numbers.find((v) => v.metric === n.metric);
      if (vc) {
        // 「本卷区间」是本卷真的会经过的范围：除了起止点，还要算上收入/支出的中间值。
        // 只拿 start..end 比会把「卷中一度冲到 1500、卷末回落到 500」这种正常波动判成越界。
        const passes = [vc.start, vc.end];
        let run = vc.start;
        const moves = [
          ...(vc.income ?? []).map((x) => ({ chapter: x.chapter, amount: Math.abs(x.amount) })),
          ...(vc.spends ?? []).map((x) => ({ chapter: x.chapter, amount: -Math.abs(x.amount) })),
        ].sort((a, b) => a.chapter - b.chapter);
        for (const mv of moves) {
          run += mv.amount;
          passes.push(run);
        }
        const lo = Math.min(...passes);
        const hi = Math.max(...passes);
        const pad = Math.max(Math.abs(vc.end - vc.start) * 0.15, 1);
        if (n.value < lo - pad || n.value > hi + pad) {
          errors.push(`第${c.chapterIdx}章：${n.metric} ${n.value} 超出本卷区间 ${lo}–${hi}`);
        }
      }
    }
    for (const [metric, value] of prevNum) {
      const now = c.numbersAfter.find((n) => n.metric === metric);
      if (!now) continue;
      if (now.value !== value) {
        // 卷纲收支计划里这一章本来就有这一笔，就算章纲正文没出现「获得/扣除」这类词，
        // 也不算凭空变化——计划本身就是收支说明。
        const planned = (opts.volume?.numbers.find((v) => v.metric === metric)?.income ?? []).some((x) => x.chapter === c.chapterIdx) ||
          (opts.volume?.numbers.find((v) => v.metric === metric)?.spends ?? []).some((x) => x.chapter === c.chapterIdx);
        const mentioned = planned || numbersIn(text).length > 0 || CHANGE_WORDS.test(text);
        if (!mentioned) errors.push(`第${c.chapterIdx}章：${metric} 从 ${value} 变到 ${now.value}，但本章没有写明收支`);
      }
    }
    const countdown = c.timeLeftAfter?.find((t) => /倒计时|剩余时间|时限|期限/.test(t.what));
    if (countdown && opts.prev?.timeLeftAfter) {
      // 只跟「同名的那个倒计时」比：一章里可能同时跑着隐藏任务 72 小时、联盟介入 24 小时，
      // 名字不同不是增加，是另一个计时器。
      const prevT = opts.prev.timeLeftAfter.find((t) => sameCountdown(t.what, countdown.what));
      const a = prevT ? toSeconds(prevT.at) : null;
      const b = toSeconds(countdown.at);
      // 上一章已经走完（0:00）的倒计时，本章重新给一个期限＝开了新一期，不是倒流。
      if (prevT && a != null && a > 0 && b != null && b > a && !RESET_WORDS.test(text)) {
        errors.push(`第${c.chapterIdx}章：倒计时「${countdown.what}」从 ${prevT.at} 增加到 ${countdown.at}，但本章没有写明重置原因`);
      }
    }
    for (const it of c.itemsAfter ?? []) {
      const before = prevItems.get(it.name);
      if ((before === "destroyed" || before === "used" || before === "lost") && it.status === "held" && !REACQUIRE_WORDS.test(text)) {
        errors.push(`第${c.chapterIdx}章：物品「${it.name}」之前是 ${before}，本章变回持有却没写如何拿回/修复`);
      }
      prevItems.set(it.name, it.status);
    }
    if (c.rankAfter && opts.book?.powerLadder.length) {
      const li = opts.book.powerLadder.indexOf(c.rankAfter);
      if (li < 0) errors.push(`第${c.chapterIdx}章：阶位「${c.rankAfter}」不在全书阶梯里`);
      const pi = prevRank ? opts.book.powerLadder.indexOf(prevRank) : -1;
      if (pi >= 0 && li >= 0 && li < pi && !DOWNGRADE_WORDS.test(text)) {
        errors.push(`第${c.chapterIdx}章：阶位从 ${prevRank} 退到 ${c.rankAfter}，但没有写跌落原因`);
      }
      if (li >= 0) prevRank = c.rankAfter;
    }
    prevNum = new Map(c.numbersAfter.map((n) => [n.metric, n.value]));
    void nums;
  }
  return errors;
}

export function renderChapterContract(c: ChapterContract | null): string {
  if (!c) return "";
  const lines: string[] = ["【本章设定契约 · 正文必须落在这些值上】"];
  if (c.numbersAfter.length) lines.push(`章末数值：${c.numbersAfter.map((n) => `${n.metric}=${n.value}`).join("；")}`);
  if (c.itemsAfter?.length) lines.push(`章末物品：${c.itemsAfter.map((i) => `${i.name}=${i.status}${i.holder ? `（${i.holder}）` : ""}`).join("；")}`);
  if (c.rankAfter) lines.push(`章末阶位：${c.rankAfter}`);
  if (c.locationAfter) lines.push(`章末位置：${c.locationAfter}`);
  if (c.timeLeftAfter?.length) lines.push(`章末倒计时：${c.timeLeftAfter.map((t) => `${t.what}=${t.at}`).join("；")}`);
  if (c.taskProgress?.length) {
    const label = { open: "进行中", done: "已完成", failed: "失败" } as const;
    lines.push(`本章任务：${c.taskProgress.map((t) => `${t.key}=${label[t.status]}`).join("；")}`);
  }
  return lines.join("\n");
}

/** 生成后写库：book/volume/chapter 三类统一入口。 */
export function persistContract(
  projectId: string,
  scope: ContractScope,
  refIdx: number,
  contract: AnyContract,
  errors: string[],
  db: Db,
  opts: { tx?: boolean } = {},
): void {
  const run = () => saveContract(projectId, scope, refIdx, contract, errors, db);
  if (opts.tx) tx(db, run);
  else run();
}

export interface VolumeContractBlocker {
  volumeIdx: number;
  fromChapter: number;
  toChapter: number;
  errors: string[];
}

/**
 * 生成章纲前的硬闸：本区间覆盖到的卷，如果契约校验没过（收支不平、阶位倒退等），
 * 就让作者先回大纲页处理，避免带着错误基线一路写下去。
 */
export function volumeContractBlockers(
  projectId: string,
  from: number,
  to: number,
  db: Db = ensureMigrated(),
): VolumeContractBlocker[] {
  const vols = db
    .prepare(
      `SELECT idx, from_chapter, to_chapter FROM outline_volume
       WHERE project_id = ? AND to_chapter >= ? AND from_chapter <= ? ORDER BY idx`,
    )
    .all(projectId, from, to) as { idx: number; from_chapter: number; to_chapter: number }[];
  const out: VolumeContractBlocker[] = [];
  for (const v of vols) {
    const c = db
      .prepare(
        `SELECT status, errors_json FROM outline_contract WHERE project_id = ? AND scope = 'volume' AND ref_idx = ?`,
      )
      .get(projectId, v.idx) as { status: string; errors_json: string | null } | undefined;
    if (!c || c.status !== "error") continue;
    let errors: string[] = [];
    try {
      const parsed = c.errors_json ? (JSON.parse(c.errors_json) as unknown) : [];
      if (Array.isArray(parsed)) errors = parsed.filter((e): e is string => typeof e === "string");
    } catch {
      errors = [];
    }
    if (!errors.length) errors = ["卷契约校验未通过"];
    out.push({ volumeIdx: v.idx, fromChapter: v.from_chapter, toChapter: v.to_chapter, errors: errors.slice(0, 6) });
  }
  return out;
}

/**
 * 写后对齐：把状态卡抽出的真实数值与本章契约的 numbersAfter 比对。
 * 只做提示（不自动改正文），由调用方决定是否置 needs_review。
 */
export function checkStateDrift(projectId: string, chapterIdx: number, db: Db): string[] {
  const cc = getContract<ChapterContract>(projectId, "chapter", chapterIdx, db)?.value;
  if (!cc) return [];
  const row = db
    .prepare("SELECT state_json FROM chapter_state WHERE project_id = ? AND chapter_idx = ?")
    .get(projectId, chapterIdx) as { state_json: string } | undefined;
  if (!row) return [];
  let numbers: { metric: string; value: number }[] = [];
  let items: { name: string; status: string }[] = [];
  try {
    const st = JSON.parse(row.state_json) as {
      numbers?: { metric: string; value: number }[];
      items?: { name: string; status: string }[];
    };
    numbers = st.numbers ?? [];
    items = st.items ?? [];
  } catch {
    return [];
  }
  const drift: string[] = [];
  for (const want of cc.numbersAfter ?? []) {
    const got = numbers.find((n) => n.metric === want.metric);
    if (!got) {
      drift.push(`${want.metric}：章纲写 ${want.value}，正文未出现该数值`);
      continue;
    }
    const tol = Math.max(Math.abs(want.value) * 0.02, 100);
    if (Math.abs(got.value - want.value) > tol) {
      drift.push(`${want.metric}：章纲写 ${want.value}，正文为 ${got.value}`);
    }
  }
  for (const want of cc.itemsAfter ?? []) {
    const got = items.find((i) => i.name === want.name || i.name.includes(want.name) || want.name.includes(i.name));
    // 状态卡只登记「本章有明确状态变化」的物品（且上限 8 条）。没登记不等于正文写错，
    // 拿缺席当矛盾会让每章结算都报假偏差；只有状态卡明确记了不同状态才算冲突。
    if (!got) continue;
    // 章纲写 unknown＝这一章没追踪该物品（或模型自己也不确定），不能当矛盾；
    // 正文状态卡写 unknown 同理。只有两边都是明确状态、且不一致才算冲突。
    if (want.status === "unknown" || got.status === "unknown") continue;
    if (got.status !== want.status) {
      drift.push(`物品「${want.name}」：章纲写 ${want.status}，正文为 ${got.status}`);
    }
  }
  if (cc.taskProgress?.length) {
    const text =
      (db.prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`).get(projectId, chapterIdx) as
        | { content: string }
        | undefined)?.content ?? "";
    for (const t of cc.taskProgress) {
      if (t.status !== "done") continue;
      if (!mentionsText(text, t.key)) drift.push(`任务「${t.key}」：章纲标为已完成，但正文没有出现这个任务`);
    }
  }
  return drift;
}

/** 宽松提及：key 或其中任意 2 字片段出现在正文里 */
function mentionsText(text: string, key: string): boolean {
  if (!key) return true;
  if (text.includes(key)) return true;
  if (key.length < 2) return false;
  for (let i = 0; i + 2 <= key.length; i++) {
    if (text.includes(key.slice(i, i + 2))) return true;
  }
  return false;
}
