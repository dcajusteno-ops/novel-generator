/**
 * 番茄小说实时分类抓取。
 * 说明：榜单里的书名用自定义字体做了字符映射，直接抓到的 bookName 是乱码，
 * 所以这里只取**分类名 + 分类 ID**（明文），作为题材体系的真实依据。
 */
import type { Db } from "../db/driver.ts";

export interface FanqieCategory {
  id: string;
  name: string;
  channel: "男频" | "女频";
}

const CACHE_KEY = "fanqie.categories";
const TTL = 6 * 60 * 60 * 1000;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

export async function fetchFanqieCategories(db: Db, force = false): Promise<{ items: FanqieCategory[]; fresh: boolean; fetchedAt: number }> {
  if (!force) {
    const cached = db.prepare(`SELECT value_json, updated_at FROM app_config WHERE key = ?`).get(CACHE_KEY) as unknown as
      | { value_json: string; updated_at: number }
      | undefined;
    if (cached && Date.now() - cached.updated_at < TTL) {
      return { items: JSON.parse(cached.value_json) as FanqieCategory[], fresh: false, fetchedAt: cached.updated_at };
    }
  }

  const res = await fetch("https://fanqienovel.com/rank", {
    headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`番茄排行榜返回 ${res.status}`);
  const html = await res.text();

  const seen = new Map<string, FanqieCategory>();
  for (const m of html.matchAll(/href="\/rank\/([0-9_]+)">([^<]{2,12})<\/a>/g)) {
    const id = m[1];
    const name = m[2].trim();
    if (!id || !name || seen.has(name)) continue;
    seen.set(name, { id, name, channel: id.startsWith("1_") ? "男频" : "女频" });
  }

  const items = [...seen.values()];
  if (items.length < 10) throw new Error(`只解析到 ${items.length} 个分类，页面结构可能变了`);

  const t = Date.now();
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(CACHE_KEY, JSON.stringify(items), t);
  return { items, fresh: true, fetchedAt: t };
}

export function categoryPromptText(items: FanqieCategory[], channel: "男频" | "女频"): string {
  const mine = items.filter((c) => c.channel === channel);
  return [
    "这是刚从番茄小说排行榜抓到的真实分类，genre 必须从这些名字里选，subGenre 可以在其下细化：",
    ...mine.map((c) => `- ${c.name}（ID ${c.id}）`),
  ].join("\n");
}
