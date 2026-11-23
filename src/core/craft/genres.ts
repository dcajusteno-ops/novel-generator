/**
 * 题材家族：把「番茄分类名 / 项目里的 genre 值 / 用户随手写的题材」归到同一族，
 * 这样题材专属方法论不会因为写法不同（「玄幻」vs「传统玄幻」）就检索不到。
 *
 * 匹配顺序 = 数组顺序：一个题材名先命中哪一族就归哪一族。
 * 没登记的题材返回空串，检索时只拿「通用」条目，不会误拿别的题材。
 */

export interface GenreFamily {
  /** 家族名，也是 craft_doc.genre 里存的值 */
  family: string;
  /** 只做归类参考，不参与过滤 */
  channel: "" | "男频" | "女频";
  aliases: string[];
}

export const GENRE_FAMILIES: GenreFamily[] = [
  // ── 男频 ──
  {
    family: "玄幻",
    channel: "男频",
    aliases: ["玄幻", "传统玄幻", "玄幻脑洞", "东方玄幻", "异世大陆", "高武玄幻"],
  },
  {
    family: "仙侠",
    channel: "男频",
    aliases: ["仙侠", "东方仙侠", "修真", "修仙", "都市修真"],
  },
  {
    family: "都市",
    channel: "男频",
    aliases: ["都市", "都市日常", "都市高武", "都市种田", "都市脑洞", "战神赘婿", "赘婿", "神豪"],
  },
  {
    family: "历史",
    channel: "男频",
    aliases: ["历史", "历史古代", "历史脑洞", "抗战谍战", "军事", "谍战"],
  },
  {
    family: "科幻",
    channel: "男频",
    aliases: ["科幻", "科幻末世", "末世", "星际", "时空"],
  },
  {
    family: "悬疑",
    channel: "男频",
    aliases: ["悬疑", "悬疑脑洞", "悬疑灵异", "灵异", "推理"],
  },
  {
    family: "奇幻",
    channel: "男频",
    aliases: ["西方奇幻", "奇幻", "克苏鲁", "无限流"],
  },
  {
    family: "游戏",
    channel: "男频",
    aliases: ["游戏体育", "游戏", "电竞", "体育"],
  },
  // ── 女频 ──
  {
    family: "快穿",
    channel: "女频",
    aliases: ["快穿", "幻言", "幻想言情", "女频衍生", "系统", "穿书"],
  },
  {
    family: "现言",
    channel: "女频",
    aliases: ["现言", "现言脑洞", "职场婚恋", "职场", "星光璀璨", "娱乐圈", "民国言情", "婚恋"],
  },
  {
    family: "古言",
    channel: "女频",
    aliases: ["古言", "古言脑洞", "古风世情", "宫斗宅斗", "宫斗", "宅斗", "玄幻言情", "古代言情"],
  },
  {
    family: "年代",
    channel: "女频",
    aliases: ["年代", "种田", "年代文", "知青", "七零", "八零"],
  },
  {
    family: "豪门",
    channel: "女频",
    aliases: ["豪门总裁", "豪门", "总裁", "霸总", "豪门世家"],
  },
  {
    family: "青春",
    channel: "女频",
    aliases: ["青春甜宠", "青春", "校园", "甜宠", "青梅竹马"],
  },
  {
    family: "女频悬疑",
    channel: "女频",
    aliases: ["女频悬疑", "悬疑言情", "无限流言情"],
  },
];

/** 题材名 → 家族名；未登记返回空串 */
export function genreFamilyOf(name: string | null | undefined): string {
  const raw = (name ?? "").trim();
  if (!raw) return "";
  // 先精确匹配，避免「玄幻言情」被「玄幻」抢先归到男频：它本身是古言的别名。
  const exact = GENRE_FAMILIES.find((f) => f.family === raw || f.aliases.includes(raw));
  if (exact) return exact.family;
  const loose = GENRE_FAMILIES.find((f) =>
    f.aliases.some((a) => {
      if (a.length < 2 || raw.length < 2) return false;
      return raw.includes(a) || a.includes(raw);
    }),
  );
  return loose?.family ?? "";
}

/**
 * 检索用的题材候选集：原文 + 家族（去重）。
 * 例：项目 genre「传统玄幻」→ ["传统玄幻", "玄幻"]，既能命中按原文标的模板，也能命中家族方法论。
 */
export function genreCandidatesOf(name: string | null | undefined): string[] {
  const raw = (name ?? "").trim();
  const family = genreFamilyOf(raw);
  const out = new Set<string>();
  if (raw) out.add(raw);
  if (family) out.add(family);
  return [...out];
}

/** 家族 → 该族的全部题材名（UI 分组展示用） */
export function aliasesOfFamily(family: string): string[] {
  const f = GENRE_FAMILIES.find((x) => x.family === family);
  return f ? [...f.aliases] : [];
}
