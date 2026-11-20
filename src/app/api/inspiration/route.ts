import { z } from "zod";
import { requireLlm } from "@/core/config/store";
import { callJson } from "@/core/llm/callJson";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const openingSchema = z.object({
  openings: z
    .array(
      z.object({
        text: z.string().min(8).max(100),
        why: z.string().max(80).optional(),
      }),
    )
    .min(3)
    .max(6),
  hooks: z.array(z.string().min(2).max(16)).max(8).optional(),
});

const protagonistSchema = z.object({
  seeds: z
    .array(
      z.object({
        name: z.string().min(2).max(6),
        archetype: z.string().min(2).max(20),
        want: z.string().min(4).max(60),
        flaw: z.string().min(4).max(60),
        bottomLine: z.string().min(4).max(60),
      }),
    )
    .min(2)
    .max(5),
});

interface Body {
  mode?: "opening" | "protagonist";
  channel?: string;
  genre?: string;
  subGenre?: string;
  freeText?: string;
  exclude?: string[];
}

export async function POST(req: Request) {
  try {
    const body = await readJson<Body>(req);
    const mode = body.mode === "protagonist" ? "protagonist" : "opening";
    const channel = (body.channel ?? "男频").slice(0, 10);
    const genre = (body.genre ?? "").slice(0, 40);
    const subGenre = (body.subGenre ?? "").slice(0, 40);
    const freeText = (body.freeText ?? "").slice(0, 300);
    const exclude = (body.exclude ?? []).filter((x) => typeof x === "string").slice(0, 20);
    const cfg = requireLlm();

    const common = [
      `频道：${channel}`,
      genre ? `题材：${genre}${subGenre ? ` · ${subGenre}` : ""}` : "题材：未定",
      freeText ? `作者已有的想法（只作参考，不要照抄）：${freeText}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    if (mode === "protagonist") {
      const res = await callJson({
        cfg,
        schema: protagonistSchema,
        stage: "inspiration.protagonist",
        maxTokens: 1800,
        temperature: 0.95,
        repairs: 2,
        system: [
          "你是网文主编，为作者提供可直接开写的主角种子。",
          "只输出 JSON。",
          "要求：姓名像真人名（2–4 个汉字），不要用「林凡」「叶辰」这类烂大街名字；原型、欲望、缺陷、底线必须互相咬合，缺陷要能让他真的吃亏。",
          '输出格式：{"seeds":[{"name":"姓名","archetype":"原型","want":"眼前最想要的具体东西","flaw":"会让他吃亏的缺陷","bottomLine":"宁死不做的事"}]}',
          exclude.length ? `不要与这些重复：${exclude.join("；")}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        user: common,
        onUsage: () => undefined,
      });
      return ok({ mode, seeds: res.value.seeds });
    }

    const res = await callJson({
      cfg,
      schema: openingSchema,
      stage: "inspiration.opening",
      maxTokens: 2200,
      temperature: 0.95,
      repairs: 2,
      system: [
        "你是网文主编，为作者提供可以直接开写的开局灵感。",
        "只输出 JSON。",
        "要求：每条必须是一句话的具体画面/事件（谁、在哪、遇到什么异常或冲突），不要写世界观说明、不要写诗、不要抽象概括。",
        "5 条之间必须有明显差异，不能都是同一种打脸或退婚。",
        '输出格式：{"openings":[{"text":"一句话开局","why":"为什么能抓住读者"}],"hooks":["爽点1","爽点2"]}',
        exclude.length ? `不要与这些重复：${exclude.join("；")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      user: common,
      onUsage: () => undefined,
    });

    return ok({ mode, openings: res.value.openings, hooks: res.value.hooks ?? [] });
  } catch (e) {
    if (e instanceof Error && /未配置|API/i.test(e.message)) {
      return fail("NO_LLM", e.message, 400);
    }
    return handleError(e);
  }
}
