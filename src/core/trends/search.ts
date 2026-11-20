import type { LlmConfig } from "../llm/providers.ts";

export interface SearchHit {
  title: string;
  snippet: string;
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

function strip(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:nbsp|amp|quot|lt|gt|#\d+);/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 从 Bing 抓实时风向。不保证成功：公开搜索页结构会变、也可能被限流。
 * 所以失败时返回空数组，让上层明确告诉用户"这次没抓到实时结果"，
 * 而不是假装联网成功。
 */
export async function searchTrends(channel: "男频" | "女频", timeoutMs = 12_000): Promise<SearchHit[]> {
  const angle = channel === "男频" ? "男频 玄幻 都市 系统 升级流" : "女频 古言 现言 甜宠 穿书";
  const queries = [`网文 ${angle} 热门套路`, `小说排行榜 ${angle}`, `${channel}小说 读者 喜好 趋势`];
  const hits: SearchHit[] = [];

  for (const q of queries) {
    if (hits.length >= 12) break;
    try {
      const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&mkt=zh-CN&setlang=zh-cn`;
      const res = await fetch(url, {
        headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const html = await res.text();

      const titles = [...html.matchAll(/<h2[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/g)].map((m) => strip(m[1]));
      const snips = [...html.matchAll(/<p[^>]*class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/g)].map((m) => strip(m[1]));

      for (let i = 0; i < titles.length && hits.length < 12; i++) {
        const title = titles[i];
        if (!title || title.length < 6) continue;
        const cjk = (title.match(/[\u4e00-\u9fa5]/g) ?? []).length;
        if (cjk < 4) continue; // 过滤掉「2026 - Wikipedia」这类噪声
        hits.push({ title: title.slice(0, 90), snippet: (snips[i] ?? "").slice(0, 180) });
      }
    } catch {
      // 一个查询失败不影响其它查询
    }
  }
  return hits;
}

export function trendContext(hits: SearchHit[]): string {
  if (hits.length === 0) {
    return "本次没有拿到可用的实时检索结果。请基于你对中文网文市场的了解，结合当前日期给出判断，并在 sourceNote 里写明「未获取到实时结果，基于模型知识」。";
  }
  return [
    "以下是刚刚联网检索到的结果片段（可能含有噪声，请甄别，不要照抄标题）：",
    ...hits.map((h, i) => `${i + 1}. ${h.title}${h.snippet ? ` —— ${h.snippet}` : ""}`),
  ].join("\n");
}

export function trendSystem(channel: "男频" | "女频", date: string): string {
  return [
    "你是中文网文市场的选题编辑。现在是 " + date + "。",
    `请根据${channel}读者的当下口味，给出 6–8 个可以直接开写的题材方向。`,
    "",
    "【硬要求】",
    "1. genre 用大类（玄幻/都市/仙侠/历史/科幻 / 古言/现言/幻言/悬疑），subGenre 用具体流派（如 复活流、规则怪谈、真假千金、先婚后爱）。",
    "2. 每个方向必须有 why（为什么现在有人看，40–80 字）和 hook（一句可直接使用的高概念开局，12–60 字）。",
    "3. tropes 给 2–4 个读者能立刻认出的套路标签。",
    "4. 不要给已经烂大街到没人签约的老套路，也不要编造平台官方榜单数据。",
    "5. 只输出 JSON，不要解释。",
    "",
    '输出格式：{"items":[{"channel":"' + channel + '","genre":"玄幻","subGenre":"复活流","why":"...","tropes":["..."],"hook":"..."}],"sourceNote":"一句话说明依据"}',
  ].join("\n");
}
