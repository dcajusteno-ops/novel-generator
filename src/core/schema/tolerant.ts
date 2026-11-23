import { z } from "zod";

/**
 * 模型输出的「枚举字段」宽容器。
 *
 * 背景：zod 的 z.enum 只认逐字匹配。模型写「持有」而不是 held、写「埋下」而不是 plant、
 * 写「铺垫」而不是 setup，整批输出就报废（卷纲上限 12 那次也是同一类问题）。
 * 这里把同义/近义说法归一，真认不出才报错，并把合法值列在错误消息里。
 */
export interface TolerantEnumOptions<T extends string> {
  /** 中文名，用于错误消息，例如「伏笔动作」 */
  label: string;
  /** 别名表：小写/去空格后的写法 → 合法值 */
  aliases?: Record<string, T>;
  /** 允许「合法值包含输入」或「输入包含合法值」这种宽松匹配（适合中文短语枚举） */
  loose?: boolean;
}

function squash(value: string): string {
  return value.replace(/[\s"'`「」『』【】()（）,，。.、:：;；/|\\-]/g, "").toLowerCase();
}

/** 构造一个宽容的枚举 schema：能归一就归一，不能就报错并列出合法值 */
export function tolerantEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  opts: TolerantEnumOptions<T[number]>,
): z.ZodType<T[number]> {
  type V = T[number];
  const allowed = values as readonly V[];
  const aliases = new Map<string, V>();
  for (const [key, value] of Object.entries(opts.aliases ?? {})) aliases.set(squash(key), value);
  for (const value of allowed) aliases.set(squash(value), value);

  return z.string().transform((raw, ctx): V => {
    const trimmed = String(raw ?? "").trim();
    const key = squash(trimmed);
    const exact = aliases.get(key);
    if (exact) return exact;
    if (opts.loose && key) {
      const hit = allowed.find((v) => {
        const sv = squash(v);
        return sv.length >= 2 && (key.includes(sv) || sv.includes(key));
      });
      if (hit) return hit;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${opts.label}只接受 ${allowed.join(" / ")}，收到「${trimmed}」`,
    });
    return z.NEVER;
  }) as unknown as z.ZodType<V>;
}

/** 伏笔动作：模型常写「埋下 / 推进 / 回收」 */
export const foreshadowActionSchema = tolerantEnum(["plant", "advance", "payoff"] as const, {
  label: "伏笔动作",
  aliases: {
    埋: "plant",
    埋下: "plant",
    埋设: "plant",
    埋伏: "plant",
    铺垫: "plant",
    planting: "plant",
    plant: "plant",
    推进: "advance",
    advancing: "advance",
    升级: "advance",
    加强: "advance",
    回收: "payoff",
    兑现: "payoff",
    收线: "payoff",
    揭开: "payoff",
    payingoff: "payoff",
  },
});

/** 物品状态 */
export const itemStatusSchema = tolerantEnum(["held", "lost", "used", "destroyed", "unknown"] as const, {
  label: "物品状态",
  aliases: {
    持有: "held",
    在手: "held",
    带着: "held",
    hold: "held",
    遗失: "lost",
    丢失: "lost",
    失去: "lost",
    lost: "lost",
    使用: "used",
    消耗: "used",
    用掉: "used",
    consumed: "used",
    损毁: "destroyed",
    销毁: "destroyed",
    毁掉: "destroyed",
    未知: "unknown",
    unknown: "unknown",
  },
});

/** 卷纲新增设定的类型 */
export const settingTypeSchema = tolerantEnum(["地点", "势力", "物品", "规则", "人物"] as const, {
  label: "设定类型",
  loose: true,
  aliases: {
    location: "地点",
    place: "地点",
    region: "地点",
    faction: "势力",
    organization: "势力",
    group: "势力",
    item: "物品",
    prop: "物品",
    rule: "规则",
    law: "规则",
    character: "人物",
    person: "人物",
    people: "人物",
  },
});

/** 卷节奏 */
export const paceSchema = tolerantEnum(["slow", "medium", "fast"] as const, {
  label: "节奏",
  aliases: {
    慢: "slow",
    慢速: "slow",
    舒缓: "slow",
    中: "medium",
    中等: "medium",
    适中: "medium",
    normal: "medium",
    快: "fast",
    快速: "fast",
    紧凑: "fast",
  },
});
