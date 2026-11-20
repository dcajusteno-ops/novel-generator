import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { DATA_DIR } from "../config/paths.ts";
import { getProject } from "../db/repos/project.ts";
import { getLlmConfig } from "../config/store.ts";
import { getImageConfig, type ImageConfig, type ImageProvider } from "../config/imageStore.ts";
import { callJson } from "../llm/callJson.ts";

const COVER_DIR = path.join(DATA_DIR, "covers");

const promptSchema = z.object({
  prompt: z.string().min(40).max(1200),
  style: z.string().max(120).optional(),
});

export type CoverStyle = "anime" | "guofeng" | "cinematic" | "realistic";

export const COVER_STYLE_LABEL: Record<CoverStyle, string> = {
  anime: "二次元 / 日系轻小说",
  guofeng: "国风 / 东方幻想",
  cinematic: "电影感 / 半写实",
  realistic: "写实 / 摄影质感",
};

const STYLE_PROMPT: Record<CoverStyle, string> = {
  anime:
    "Japanese anime light-novel cover illustration, clean line art, cel shading, expressive detailed eyes, soft rim light, vibrant harmonious colors, 2D illustration, absolutely not photorealistic",
  guofeng:
    "Chinese oriental fantasy illustration, elegant traditional costume and architecture, flowing ink-brush texture, muted mineral pigments, misty cinematic atmosphere, painted book cover",
  cinematic:
    "cinematic semi-realistic digital painting, dramatic chiaroscuro, film-still composition, detailed textures, atmospheric haze, high production value",
  realistic:
    "photorealistic editorial book cover photography, natural skin texture, realistic lighting and materials, shallow depth of field, cinematic color grading",
};

export function normalizeCoverStyle(v: unknown): CoverStyle {
  return v === "guofeng" || v === "cinematic" || v === "realistic" || v === "anime" ? v : "anime";
}

export type CoverComposition = "typographic" | "scenery" | "character";

export const COVER_COMPOSITION_LABEL: Record<CoverComposition, string> = {
  typographic: "文字海报 / 无人物",
  scenery: "场景封面 / 无人物",
  character: "人物封面",
};

const COMPOSITION_PROMPT: Record<CoverComposition, string> = {
  typographic:
    "Typographic editorial book-cover poster. Absolutely no people, no characters, no faces, no human figures, no silhouettes of people. Build the image from symbolic objects, paper texture, ink, light, geometry and genre motifs, with large clean negative space in the upper or lower third reserved for the title. The composition must read as a designed book cover, not a character illustration",
  scenery:
    "Environment and object focused book cover. Absolutely no people, no characters, no faces, no human figures. A single evocative scene or symbolic still life that captures the genre and central conflict, cinematic depth, large clean area reserved for the title",
  character:
    "Character-focused book cover with one clear protagonist, strong silhouette, expressive pose and genre-appropriate costume, cinematic composition with clean space for the title",
};

export function normalizeCoverComposition(v: unknown): CoverComposition {
  return v === "scenery" || v === "character" || v === "typographic" ? v : "typographic";
}

export interface CoverMeta {
  exists: boolean;
  version: number | null;
  prompt?: string;
  style?: string;
  provider?: string;
  model?: string;
  contentType?: string;
  /** 用户选择的画风预设：anime / guofeng / cinematic / realistic */
  stylePreset?: CoverStyle;
  /** 用户选择的构图：typographic / scenery / character */
  composition?: CoverComposition;
  createdAt?: number;
}

function paths(projectId: string) {
  return {
    image: path.join(COVER_DIR, `${projectId}.jpg`),
    meta: path.join(COVER_DIR, `${projectId}.json`),
  };
}

/** 同步读取封面元信息，供首页/工作台服务端渲染 */
export function getCoverMeta(projectId: string): CoverMeta {
  const p = paths(projectId);
  try {
    const st = fs.statSync(p.image);
    if (!st.isFile() || st.size < 1000) return { exists: false, version: null };
    let meta: Omit<CoverMeta, "exists" | "version"> = {};
    try {
      meta = JSON.parse(fs.readFileSync(p.meta, "utf8")) as Omit<CoverMeta, "exists" | "version">;
    } catch {
      meta = {};
    }
    return { ...meta, exists: true, version: Math.round(st.mtimeMs) };
  } catch {
    return { exists: false, version: null };
  }
}

export function getCoverFilePath(projectId: string): string {
  return paths(projectId).image;
}

interface ProjectCoverFacts {
  title: string;
  channel: string;
  genre: string;
  subGenre: string;
  targetChapters: number;
  tone: string;
  logline: string;
  theme: string;
  coreConflict: string;
  worldStakes: string;
  protagonistName: string;
  protagonistIdentity: string;
  protagonistWant: string;
  world: string;
  hooks: string[];
}

function collectFacts(projectId: string, db: Db): ProjectCoverFacts {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");

  const brief = db
    .prepare(`SELECT protagonist_seed_json, hook_preference_json, tone FROM project_brief WHERE project_id = ?`)
    .get(projectId) as unknown as
    | { protagonist_seed_json: string | null; hook_preference_json: string | null; tone: string | null }
    | undefined;

  let seed: Record<string, unknown> = {};
  try {
    seed = brief?.protagonist_seed_json ? (JSON.parse(brief.protagonist_seed_json) as Record<string, unknown>) : {};
  } catch {
    seed = {};
  }
  let hooks: string[] = [];
  try {
    hooks = brief?.hook_preference_json ? (JSON.parse(brief.hook_preference_json) as string[]) : [];
  } catch {
    hooks = [];
  }

  const book = db
    .prepare(`SELECT logline, theme, ending FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as { logline: string; theme: string; ending: string } | undefined;

  let detail: { coreConflict?: string; worldStakes?: string; readerPromise?: string } = {};
  try {
    const row = db
      .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
      .get(projectId) as unknown as { detail_json: string } | undefined;
    detail = row ? (JSON.parse(row.detail_json) as typeof detail) : {};
  } catch {
    detail = {};
  }

  const protagonist = db
    .prepare(`SELECT name, profile_json FROM character WHERE project_id = ? AND role = 'protagonist' LIMIT 1`)
    .get(projectId) as unknown as { name: string; profile_json: string } | undefined;
  let profile: Record<string, unknown> = {};
  try {
    profile = protagonist?.profile_json ? (JSON.parse(protagonist.profile_json) as Record<string, unknown>) : {};
  } catch {
    profile = {};
  }

  const arc = db
    .prepare(`SELECT summary FROM story_arc WHERE project_id = ? AND kind = 'opening_hook' LIMIT 1`)
    .get(projectId) as unknown as { summary: string } | undefined;

  return {
    title: project.title,
    channel: project.channel ?? "",
    genre: project.genre ?? "",
    subGenre: project.sub_genre ?? "",
    targetChapters: project.target_chapters,
    tone: brief?.tone ?? "terse",
    logline: book?.logline ?? arc?.summary ?? "",
    theme: book?.theme ?? "",
    coreConflict: detail.coreConflict ?? "",
    worldStakes: detail.worldStakes ?? "",
    protagonistName: String(seed.name ?? protagonist?.name ?? ""),
    protagonistIdentity: String(profile.identity ?? seed.archetype ?? ""),
    protagonistWant: String(seed.want ?? profile.want ?? ""),
    world: project.world_digest ?? "",
    hooks,
  };
}

function fallbackPrompt(f: ProjectCoverFacts, style: CoverStyle, composition: CoverComposition): string {
  return [
    `Vertical book cover illustration for a Chinese ${f.genre}${f.subGenre ? ` (${f.subGenre})` : ""} novel.`,
    f.logline ? `Story: ${f.logline}.` : "",
    f.protagonistName && composition === "character"
      ? `Main character: ${f.protagonistName}${f.protagonistIdentity ? `, ${f.protagonistIdentity}` : ""}.`
      : "",
    f.coreConflict ? `Central conflict: ${f.coreConflict}.` : "",
    f.world ? `World: ${f.world.slice(0, 160)}.` : "",
    `Art style: ${STYLE_PROMPT[style]}.`,
    `Composition: ${COMPOSITION_PROMPT[composition]}.`,
    "Dramatic composition, rich atmospheric detail, strong silhouette, professional book cover art, vertical 2:3 composition, clean space for the title.",
    "Absolutely no text, no letters, no Chinese characters, no logo, no watermark.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** 自动从小说信息生成英文封面提示词；有模型时让模型写，没有则用规则模板 */
export async function buildCoverPrompt(
  projectId: string,
  style: CoverStyle,
  composition: CoverComposition,
  db: Db = ensureMigrated(),
): Promise<{
  prompt: string;
  style: string;
  generatedBy: "llm" | "rules";
}> {
  const f = collectFacts(projectId, db);
  const cfg = getLlmConfig(db);
  if (!cfg) return { prompt: fallbackPrompt(f, style, composition), style: f.genre, generatedBy: "rules" };

  try {
    const res = await callJson({
      cfg,
      schema: promptSchema,
      stage: "cover.prompt",
      maxTokens: 700,
      temperature: 0.85,
      repairs: 1,
      system: [
        "你是资深图书封面美术指导，负责把小说内容转成文生图模型的英文提示词。",
        "只输出 JSON，不要解释。",
        "",
        "【画风 · 必须严格遵守】",
        `${COVER_STYLE_LABEL[style]}：${STYLE_PROMPT[style]}`,
        "prompt 里必须明确写出这个画风，不能让模型自己决定写实或二次元。",
        "",
        "【构图 · 必须严格遵守】",
        `${COVER_COMPOSITION_LABEL[composition]}：${COMPOSITION_PROMPT[composition]}`,
        composition === "typographic"
          ? "这是文字海报封面：画面里绝对不要出现任何人物、角色、脸、人体轮廓；靠符号、物件、纸张、光影、几何与题材元素构图，并留出大块干净区域给书名。"
          : composition === "scenery"
            ? "这是场景封面：画面里绝对不要出现人物；用环境或象征性物件讲清题材与冲突，留出干净区域给书名。"
            : "这是人物封面：只画一个清晰的主角，构图要给书名留空间。",
        "",
        "【要求】",
        "1. 输出竖版书籍封面插画提示词（2:3），画面主体明确、构图有张力，预留标题空间。",
        "2. 必须贴合题材、时代、主角身份与核心冲突，不要写成泛泛的奇幻风景。",
        "3. 只描述画面：人物/场景/光线/色彩/氛围/材质/镜头。不要写书名、作者、章节名。",
        "4. 严禁画面中出现任何文字、字母、汉字、logo、水印、边框、拼贴。",
        "5. 不要指名具体艺术家；可以用流派、光线、镜头语言描述风格。",
        "6. prompt 必须是英文，长度 60–300 个英文单词。",
        "",
        '输出格式：{"prompt":"英文提示词","style":"一句话风格标签"}',
      ].join("\n"),
      user: [
        `书名：${f.title}`,
        `频道/题材：${f.channel} · ${f.genre}${f.subGenre ? ` · ${f.subGenre}` : ""}`,
        `指定画风：${COVER_STYLE_LABEL[style]}`,
        `指定构图：${COVER_COMPOSITION_LABEL[composition]}`,
        `构图要求：${COMPOSITION_PROMPT[composition]}`,
        `叙事语气：${f.tone}`,
        f.logline ? `一句话故事：${f.logline}` : "",
        f.theme ? `主题：${f.theme}` : "",
        f.coreConflict ? `核心冲突：${f.coreConflict}` : "",
        f.worldStakes ? `世界赌注：${f.worldStakes}` : "",
        f.protagonistName ? `主角：${f.protagonistName}` : "",
        f.protagonistIdentity ? `身份：${f.protagonistIdentity}` : "",
        f.protagonistWant ? `眼前目标：${f.protagonistWant}` : "",
        f.world ? `世界设定：${f.world.slice(0, 300)}` : "",
        f.hooks.length ? `读者爽点：${f.hooks.join("、")}` : "",
        `体量：${f.targetChapters} 章`,
        "",
        `请用「${COVER_STYLE_LABEL[style]}」画风、「${COVER_COMPOSITION_LABEL[composition]}」构图，为这本书设计一张能让人在信息流里停下来的封面插画，并输出英文提示词。`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
    const prompt = res.value.prompt.trim();
    if (prompt.length >= 40) {
      return { prompt, style: res.value.style ?? f.genre, generatedBy: "llm" };
    }
  } catch {
    /* 模型失败时退回规则模板，封面功能不因 LLM 失败而不可用 */
  }
  return { prompt: fallbackPrompt(f, style, composition), style: f.genre, generatedBy: "rules" };
}

export interface GenerateCoverResult {
  version: number;
  prompt: string;
  style: string;
  stylePreset: CoverStyle;
  composition: CoverComposition;
  generatedBy: "llm" | "rules";
  provider: ImageProvider;
  model: string;
  contentType: string;
  bytes: number;
}

interface ImageBufferResult {
  buf: Buffer;
  contentType: string;
  provider: ImageProvider;
  model: string;
}

/** 真正调生图接口：按配置走 Pollinations 或 Cloudflare Workers AI */
async function generateImageBuffer(prompt: string, cfg: ImageConfig): Promise<ImageBufferResult> {
  const seed = Math.floor(Math.random() * 1_000_000_000);

  if (cfg.provider === "cloudflare") {
    const { accountId, apiToken, model } = cfg.cloudflare;
    if (!accountId || !apiToken) {
      throw new Error("Cloudflare Workers AI 还没配置 Account ID / API Token，请到「设置 → 生图 API」填写");
    }
    const id = model.trim() || "@cf/black-forest-labs/flux-1-schnell";
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${id}`;
    const isSdxl = /stable-diffusion/i.test(id);
    const body = isSdxl
      ? {
          prompt,
          negative_prompt: "text, letters, watermark, logo, signature, frame, collage",
          width: 768,
          height: 1152,
          num_steps: 8,
          guidance: 7,
          seed,
        }
      : // Flux schnell 的 REST schema 只接受 prompt / steps；
        // 文档示例里的 seed 字段会被服务端判为非法属性（400）。
        { prompt: prompt.slice(0, 2048), steps: 4 };

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new Error(`Cloudflare Workers AI 请求失败：${(e as Error).message}`);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { errors?: { message?: string }[] };
        detail = j.errors?.map((e) => e.message ?? "").filter(Boolean).join("；") || detail;
      } catch {
        /* 保留原文 */
      }
      throw new Error(`Cloudflare Workers AI 返回 ${res.status}${detail ? `：${detail}` : ""}`);
    }

    const type = res.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      const j = (await res.json()) as {
        result?: { image?: string };
        image?: string;
        errors?: { message?: string }[];
      };
      const b64 = j.result?.image ?? j.image;
      if (!b64) {
        const detail = j.errors?.map((e) => e.message ?? "").filter(Boolean).join("；");
        throw new Error(`Cloudflare 没有返回图片${detail ? `：${detail}` : ""}`);
      }
      const data = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
      const buf = Buffer.from(data, "base64");
      if (buf.length < 2_000) throw new Error("Cloudflare 返回的图片过小，请重试");
      return { buf, contentType: "image/jpeg", provider: "cloudflare", model: id };
    }
    if (type.startsWith("image/")) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 2_000) throw new Error("Cloudflare 返回的图片过小，请重试");
      return { buf, contentType: type.split(";")[0], provider: "cloudflare", model: id };
    }
    throw new Error(`Cloudflare 返回了未知内容（${type || "unknown"}）`);
  }

  // Pollinations：免费、无需 Key；匿名约 45 秒 1 张，带小水印
  const base = (cfg.pollinations.baseUrl || "https://image.pollinations.ai").replace(/\/+$/, "");
  const url = new URL(`${base}/prompt/${encodeURIComponent(prompt)}`);
  url.searchParams.set("width", "768");
  url.searchParams.set("height", "1152");
  url.searchParams.set("model", cfg.pollinations.model || "flux");
  url.searchParams.set("nologo", "true");
  url.searchParams.set("enhance", "true");
  url.searchParams.set("seed", String(seed));

  let res: Response;
  try {
    res = await fetch(url, {
      headers: cfg.pollinations.token ? { authorization: `Bearer ${cfg.pollinations.token}` } : undefined,
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    throw new Error(`Pollinations 请求失败：${(e as Error).message}`);
  }
  if (res.status === 402 || res.status === 429) {
    const retry = res.headers.get("retry-after");
    throw new Error(
      `Pollinations 免费接口正在限流，请 ${retry ? `${retry} 秒` : "约 45 秒"}后再试；也可以在「设置 → 生图 API」配置 Token 提升额度`,
    );
  }
  if (!res.ok) throw new Error(`Pollinations 返回 ${res.status}`);

  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) {
    throw new Error(`Pollinations 没有返回图片（${type || "unknown"}）`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 5_000) throw new Error("生图接口返回的图片过小，请重试");
  return {
    buf,
    contentType: type.split(";")[0] || "image/jpeg",
    provider: "pollinations",
    model: cfg.pollinations.model || "flux",
  };
}

/**
 * 生成封面：先自动写提示词，再按用户在「设置 → 生图 API」里选的供应商出图。
 * 图片落盘到 data/covers/<projectId>.jpg，元信息落盘为同名 json。
 */
export async function generateCover(
  projectId: string,
  stylePreset: CoverStyle = "anime",
  composition: CoverComposition = "typographic",
  db: Db = ensureMigrated(),
): Promise<GenerateCoverResult> {
  const cfg = getImageConfig(db);
  const { prompt, style, generatedBy } = await buildCoverPrompt(projectId, stylePreset, composition, db);
  const out = await generateImageBuffer(prompt, cfg);

  await fs.promises.mkdir(COVER_DIR, { recursive: true });
  const p = paths(projectId);
  await fs.promises.writeFile(p.image, out.buf);
  const st = await fs.promises.stat(p.image);
  const createdAt = Date.now();
  const meta: CoverMeta = {
    exists: true,
    version: Math.round(st.mtimeMs),
    prompt,
    style,
    stylePreset,
    composition,
    provider: out.provider,
    model: out.model,
    contentType: out.contentType,
    createdAt,
  };
  await fs.promises.writeFile(p.meta, JSON.stringify(meta, null, 2), "utf8");

  return {
    version: meta.version!,
    prompt,
    style,
    stylePreset,
    composition,
    generatedBy,
    provider: out.provider,
    model: out.model,
    contentType: out.contentType,
    bytes: out.buf.length,
  };
}

/** 设置页「测试生图」：用当前表单配置出一张小图，不落盘 */
export async function testImageConfig(
  cfg: ImageConfig,
): Promise<{ dataUrl: string; bytes: number; provider: ImageProvider; model: string; ms: number }> {
  const t0 = Date.now();
  const out = await generateImageBuffer(
    "A minimalist illustration of an open ancient book and a golden feather on a dark purple desk, soft cinematic light, no text, no letters, no watermark",
    cfg,
  );
  return {
    dataUrl: `data:${out.contentType};base64,${out.buf.toString("base64")}`,
    bytes: out.buf.length,
    provider: out.provider,
    model: out.model,
    ms: Date.now() - t0,
  };
}
