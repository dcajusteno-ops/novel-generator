import { gzipSync } from "node:zlib";
import { parsePhoneBook, type PhoneBook } from "./book.ts";

/**
 * PC → 手机 的局域网客户端。
 *
 * 所有请求都从 Next 服务端发出（不是浏览器直连），所以没有 CORS / 混合内容问题；
 * 目标地址只允许局域网私有地址或 localhost，避免把本机当成任意 URL 代理。
 */

export const PHONE_DEFAULT_PORT = 8765;
/** 传输整本书（430 章、多 MB 正文）走 Wi-Fi 也要几十秒，超时按传输算 */
export const PHONE_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_CHARS = 32 * 1024 * 1024;
/** 请求体超过这个体积就 gzip：手机端会按 content-encoding 解压 */
const GZIP_THRESHOLD = 64 * 1024;

/** BufferSource → 独立 ArrayBuffer，避免 Uint8Array<ArrayBufferLike> 与 BodyInit 的类型冲突。 */
function toBodyInit(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

export interface PhoneTarget {
  host: string;
  port: number;
  pin: string;
}

export class PhoneError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "PhoneError";
    this.code = code;
    this.status = status;
  }
}

const PRIVATE_V4 =
  /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

export function isAllowedHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h === "[::1]") return true;
  if (PRIVATE_V4.test(h)) return true;
  // mDNS 主机名（Windows/Android 都支持 *​.local）
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local$/.test(h)) return true;
  return false;
}

/** 接受 `192.168.1.8` / `192.168.1.8:8765` / `http://192.168.1.8:8765/` 三种写法。 */
export function normalizeTarget(hostInput: string, pin: string, portInput?: string | number): PhoneTarget {
  let raw = String(hostInput ?? "").trim();
  if (!raw) throw new PhoneError("INVALID", "请先填写手机的 IP 地址", 422);
  raw = raw.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  // 去掉可能带上的路径
  const slash = raw.indexOf("/");
  if (slash >= 0) raw = raw.slice(0, slash);

  let host = raw;
  let port = Number(portInput) || 0;
  const v4port = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})$/.exec(raw);
  const nameport = /^([a-z0-9.-]+):(\d{2,5})$/i.exec(raw);
  if (v4port) {
    host = v4port[1];
    port = port || Number(v4port[2]);
  } else if (nameport) {
    host = nameport[1];
    port = port || Number(nameport[2]);
  }
  host = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!isAllowedHost(host)) {
    throw new PhoneError("INVALID", `只支持局域网内网地址（当前填的是 ${host}）`, 422);
  }
  if (!port) port = PHONE_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PhoneError("INVALID", "端口不合法", 422);
  }
  const pinText = String(pin ?? "").trim();
  if (!/^\d{4}$/.test(pinText)) throw new PhoneError("INVALID", "PIN 应为 4 位数字（显示在手机「传输」页）", 422);

  return { host, port, pin: pinText };
}

interface PhoneEnvelope {
  ok?: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
}

async function callJson(
  target: PhoneTarget,
  path: string,
  init: { method?: string; body?: unknown; pinRequired?: boolean } = {},
): Promise<unknown> {
  const url = `http://${target.host}:${target.port}${path}`;
  const headers: Record<string, string> = { accept: "application/json", "accept-encoding": "gzip" };
  if (init.pinRequired !== false) headers["x-phone-pin"] = target.pin;

  let payload: Uint8Array | undefined;
  if (init.body !== undefined) {
    const raw = Buffer.from(JSON.stringify(init.body), "utf8");
    if (raw.byteLength > GZIP_THRESHOLD) {
      payload = gzipSync(raw);
      headers["content-type"] = "application/json";
      headers["content-encoding"] = "gzip";
    } else {
      payload = raw;
      headers["content-type"] = "application/json";
    }
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? "GET",
      headers,
      body: payload ? toBodyInit(payload) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(PHONE_TIMEOUT_MS),
    });
  } catch (e) {
    const name = (e as { name?: string })?.name;
    const reason =
      name === "TimeoutError" || name === "AbortError"
        ? `手机没有响应（${Math.round(PHONE_TIMEOUT_MS / 1000)} 秒超时）`
        : "连不上手机";
    throw new PhoneError(
      "UNREACHABLE",
      `${reason}：${target.host}:${target.port}。确认手机和电脑在同一 Wi-Fi、阅读器已打开「局域网」、IP 没写错。`,
      502,
    );
  }

  // Node 的 fetch 会自动解掉 Content-Encoding: gzip，这里直接取文本
  const text = await res.text();
  if (text.length > MAX_RESPONSE_CHARS) {
    throw new PhoneError("TOO_LARGE", "手机返回的数据过大，已中止", 502);
  }
  let json: PhoneEnvelope;
  try {
    json = JSON.parse(text) as PhoneEnvelope;
  } catch {
    throw new PhoneError("BAD_RESPONSE", `手机返回的不是合法 JSON（HTTP ${res.status}）`, 502);
  }
  if (!res.ok || json.ok === false) {
    const code = json.error?.code ?? `HTTP_${res.status}`;
    const message = json.error?.message ?? `手机返回 HTTP ${res.status}`;
    if (res.status === 401) throw new PhoneError("PIN", "PIN 不正确，请对照手机「传输」页重新输入", 401);
    throw new PhoneError(code, message, res.status >= 400 && res.status < 500 ? res.status : 502);
  }
  return json.data ?? json;
}

export interface PhoneStatus {
  ip: string;
  port: number;
  version: string;
  lanEnabled: boolean;
  books: { bookId: string; title: string; chapters: number; updatedAt: number }[];
}

export async function pingPhone(target: PhoneTarget): Promise<PhoneStatus> {
  const data = (await callJson(target, "/api/status")) as Partial<PhoneStatus> | null;
  return {
    ip: typeof data?.ip === "string" ? data.ip : target.host,
    port: Number(data?.port) || target.port,
    version: typeof data?.version === "string" ? data.version : "",
    lanEnabled: Boolean(data?.lanEnabled),
    books: Array.isArray(data?.books) ? data!.books! : [],
  };
}

export interface PushResult {
  added: number;
  updated: number;
  unchanged: number;
  conflicts: number[];
  title: string;
}

/** 把整本书 POST 给手机；手机按 baseHash 合并，冲突章保留手机版。 */
export async function pushBookToPhone(target: PhoneTarget, book: PhoneBook, force = false): Promise<PushResult> {
  const data = (await callJson(target, `/api/import${force ? "?force=1" : ""}`, {
    method: "POST",
    body: book,
  })) as Partial<PushResult> | null;
  return {
    added: Number(data?.added) || 0,
    updated: Number(data?.updated) || 0,
    unchanged: Number(data?.unchanged) || 0,
    conflicts: Array.isArray(data?.conflicts) ? data!.conflicts!.map(Number) : [],
    title: typeof data?.title === "string" ? data.title : book.title,
  };
}

/** 从手机取回这本书（含 baseHash 与阅读进度）。 */
export async function pullPhoneBook(target: PhoneTarget, projectId: string): Promise<PhoneBook> {
  const data = await callJson(target, `/api/export/${encodeURIComponent(projectId)}`);
  return parsePhoneBook(data);
}
