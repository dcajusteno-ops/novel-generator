import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { now } from "../util/id.ts";

const KEY = "image";

export type ImageProvider = "pollinations" | "cloudflare";

export interface ImageConfig {
  provider: ImageProvider;
  pollinations: {
    token: string;
    model: string;
    baseUrl: string;
  };
  cloudflare: {
    accountId: string;
    apiToken: string;
    model: string;
  };
}

export const IMAGE_DEFAULTS: ImageConfig = {
  provider: "pollinations",
  pollinations: {
    token: "",
    model: "flux",
    baseUrl: "https://image.pollinations.ai",
  },
  cloudflare: {
    accountId: "",
    apiToken: "",
    model: "@cf/black-forest-labs/flux-1-schnell",
  },
};

function str(v: unknown, fallback: string, max = 500): string {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : fallback;
}

function envDefaults(): ImageConfig {
  return {
    provider:
      process.env.COVER_IMAGE_PROVIDER === "cloudflare" || process.env.COVER_IMAGE_PROVIDER === "pollinations"
        ? (process.env.COVER_IMAGE_PROVIDER as ImageProvider)
        : process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN
          ? "cloudflare"
          : "pollinations",
    pollinations: {
      token: (process.env.POLLINATIONS_TOKEN ?? "").trim(),
      model: (process.env.POLLINATIONS_MODEL ?? "").trim() || IMAGE_DEFAULTS.pollinations.model,
      baseUrl:
        (process.env.POLLINATIONS_IMAGE_URL ?? "").trim().replace(/\/+$/, "") ||
        IMAGE_DEFAULTS.pollinations.baseUrl,
    },
    cloudflare: {
      accountId: (process.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim(),
      apiToken: (process.env.CLOUDFLARE_API_TOKEN ?? "").trim(),
      model: (process.env.CLOUDFLARE_IMAGE_MODEL ?? "").trim() || IMAGE_DEFAULTS.cloudflare.model,
    },
  };
}

function readRaw(db: Db): Record<string, unknown> | null {
  const row = db.prepare(`SELECT value_json FROM app_config WHERE key = ?`).get(KEY) as unknown as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 数据库配置优先，其次环境变量，最后默认值 */
export function getImageConfig(db: Db = ensureMigrated()): ImageConfig {
  const base = envDefaults();
  const raw = readRaw(db);
  if (!raw) return base;

  const pollinations = (raw.pollinations ?? {}) as Record<string, unknown>;
  const cloudflare = (raw.cloudflare ?? {}) as Record<string, unknown>;
  const provider =
    raw.provider === "cloudflare" || raw.provider === "pollinations"
      ? (raw.provider as ImageProvider)
      : base.provider;

  return {
    provider,
    pollinations: {
      token: str(pollinations.token, base.pollinations.token, 1000),
      model: str(pollinations.model, base.pollinations.model, 100),
      baseUrl: str(pollinations.baseUrl, base.pollinations.baseUrl, 300).replace(/\/+$/, ""),
    },
    cloudflare: {
      accountId: str(cloudflare.accountId, base.cloudflare.accountId, 100),
      apiToken: str(cloudflare.apiToken, base.cloudflare.apiToken, 1000),
      model: str(cloudflare.model, base.cloudflare.model, 100),
    },
  };
}

export interface ImageConfigInput {
  provider?: unknown;
  pollinations?: { token?: unknown; model?: unknown; baseUrl?: unknown };
  cloudflare?: { accountId?: unknown; apiToken?: unknown; model?: unknown };
}

/** 输入里的脱敏串（含 •）或空值都表示保留原密钥 */
function mergeSecret(input: unknown, existing: string): string {
  if (typeof input !== "string") return existing;
  const v = input.trim();
  if (!v) return existing;
  if (v.includes("•") || v.includes("*")) return existing;
  return v.slice(0, 1000);
}

/** 把前端表单合并到现有配置；脱敏串表示保留原密钥 */
export function mergeImageConfig(input: ImageConfigInput, existing: ImageConfig): ImageConfig {
  const provider =
    input.provider === "cloudflare" || input.provider === "pollinations"
      ? (input.provider as ImageProvider)
      : existing.provider;

  return {
    provider,
    pollinations: {
      token: mergeSecret(input.pollinations?.token, existing.pollinations.token),
      model: str(input.pollinations?.model, existing.pollinations.model, 100),
      baseUrl: str(input.pollinations?.baseUrl, existing.pollinations.baseUrl, 300).replace(/\/+$/, ""),
    },
    cloudflare: {
      accountId: str(input.cloudflare?.accountId, existing.cloudflare.accountId, 100),
      apiToken: mergeSecret(input.cloudflare?.apiToken, existing.cloudflare.apiToken),
      model: str(input.cloudflare?.model, existing.cloudflare.model, 100),
    },
  };
}

export function saveImageConfig(input: ImageConfigInput, db: Db = ensureMigrated()): ImageConfig {
  const cfg = mergeImageConfig(input, getImageConfig(db));

  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(KEY, JSON.stringify(cfg), now());

  return cfg;
}

export function maskSecret(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••••${key.slice(-4)}`;
}

export interface ImageConfigView {
  provider: ImageProvider;
  pollinations: {
    tokenMasked: string;
    hasToken: boolean;
    model: string;
    baseUrl: string;
  };
  cloudflare: {
    accountId: string;
    apiTokenMasked: string;
    hasToken: boolean;
    model: string;
  };
  ready: boolean;
  source: "db" | "env";
}

export function imageConfigView(db: Db = ensureMigrated()): ImageConfigView {
  const cfg = getImageConfig(db);
  const raw = readRaw(db);
  return {
    provider: cfg.provider,
    pollinations: {
      tokenMasked: maskSecret(cfg.pollinations.token),
      hasToken: Boolean(cfg.pollinations.token),
      model: cfg.pollinations.model,
      baseUrl: cfg.pollinations.baseUrl,
    },
    cloudflare: {
      accountId: cfg.cloudflare.accountId,
      apiTokenMasked: maskSecret(cfg.cloudflare.apiToken),
      hasToken: Boolean(cfg.cloudflare.apiToken),
      model: cfg.cloudflare.model,
    },
    ready:
      cfg.provider === "pollinations" ||
      Boolean(cfg.cloudflare.accountId && cfg.cloudflare.apiToken),
    source: raw ? "db" : "env",
  };
}
