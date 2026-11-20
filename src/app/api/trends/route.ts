import { z } from "zod";
import { ensureMigrated } from "@/core/db/migrate.ts";
import { now, ulid } from "@/core/util/id.ts";
import { requireLlm } from "@/core/config/store.ts";
import { callJson } from "@/core/llm/callJson.ts";
import { searchTrends, trendContext, trendSystem } from "@/core/trends/search.ts";
import { categoryPromptText, fetchFanqieCategories } from "@/core/trends/fanqie.ts";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const trendSchema = z.object({
  items: z
    .array(
      z.object({
        channel: z.enum(["男频", "女频"]),
        genre: z.string().min(2).max(10),
        subGenre: z.string().min(2).max(14),
        why: z.string().min(10).max(160),
        tropes: z.array(z.string().min(2).max(14)).max(4),
        hook: z.string().min(8).max(100),
      }),
    )
    .min(4)
    .max(8),
  sourceNote: z.string().max(200).optional(),
});

export type TrendPayload = z.infer<typeof trendSchema>;

const TTL = 6 * 60 * 60 * 1000;

export async function POST(req: Request) {
  try {
    const body = await readJson<{ channel?: string; force?: boolean; exclude?: string[] }>(req);
    const channel = body.channel === "女频" ? "女频" : "男频";
    const exclude = Array.isArray(body.exclude)
      ? body.exclude.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 20)
      : [];
    const db = ensureMigrated();
    const key = `trends.${channel}`;

    if (!body.force) {
      const cached = db.prepare(`SELECT value_json, updated_at FROM app_config WHERE key = ?`).get(key) as unknown as
        | { value_json: string; updated_at: number }
        | undefined;
      if (cached && Date.now() - cached.updated_at < TTL) {
        const v = JSON.parse(cached.value_json) as { payload: TrendPayload; hits: number };
        return ok({
          ...v.payload,
          fetchedAt: cached.updated_at,
          fresh: false,
          hits: v.hits,
          note: "缓存（6 小时内）",
        });
      }
    }

    const cfg = requireLlm(db);
    const hits = await searchTrends(channel);
    let categoriesText = "";
    try {
      const fc = await fetchFanqieCategories(db);
      categoriesText = categoryPromptText(fc.items, channel);
    } catch {
      categoriesText = "";
    }
    const date = new Date().toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });

    const { value } = await callJson({
      cfg,
      schema: trendSchema,
      stage: `trends.${channel}`,
      maxTokens: 2048,
      temperature: 0.9,
      repairs: 2,
      system: trendSystem(channel, date),
      user: [
        `目标频道：${channel}`,
        `当前日期：${date}`,
        "",
        categoriesText || "（没拿到番茄实时分类，按常见大类给）",
        "",
        ...(exclude.length > 0 ? [`不要重复这些已经给过的方向：${exclude.join("、")}`, ""] : []),
        trendContext(hits),
        "",
        "请输出 6–8 个方向的 JSON。genre 必须来自上面的真实分类名；subGenre 在其下细化。",
      ].join("\n"),
      onUsage: (u) => {
        db.prepare(
          `INSERT INTO llm_call_log (id, project_id, stage, model, kind, prompt_tokens, completion_tokens, latency_ms, ok, created_at)
           VALUES (?, '', ?, ?, 'json', ?, ?, ?, 1, ?)`,
        ).run(ulid(), `trends.${channel}`, u.model, u.promptTokens, u.completionTokens, u.latencyMs, now());
      },
    });

    const t = now();
    db.prepare(
      `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify({ payload: value, hits: hits.length }), t);

    return ok({
      ...value,
      fetchedAt: t,
      fresh: true,
      hits: hits.length,
      note: hits.length ? `结合 ${hits.length} 条实时检索结果生成` : "未抓到实时结果，基于模型知识生成",
    });
  } catch (e) {
    return handleError(e);
  }
}
