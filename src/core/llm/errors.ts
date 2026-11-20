export type LlmErrorCode =
  | "AUTH"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "RATE_LIMIT"
  | "SERVER"
  | "TIMEOUT"
  | "NETWORK"
  | "ABORTED"
  | "PARSE"
  | "CONTEXT_OVERFLOW"
  | "UNKNOWN";

export class LlmError extends Error {
  code: LlmErrorCode;
  status?: number;
  retryable: boolean;
  detail?: string;

  constructor(code: LlmErrorCode, message: string, opts: { status?: number; retryable?: boolean; detail?: string } = {}) {
    super(message);
    this.name = "LlmError";
    this.code = code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? defaultRetryable(code);
    this.detail = opts.detail;
  }
}

function defaultRetryable(code: LlmErrorCode): boolean {
  return code === "RATE_LIMIT" || code === "SERVER" || code === "TIMEOUT" || code === "NETWORK";
}

export function classifyHttp(status: number, body: string): LlmError {
  const snippet = body.slice(0, 600);
  if (status === 401 || status === 403) {
    return new LlmError("AUTH", "API Key 无效或无权限（401/403）", { status, detail: snippet });
  }
  if (status === 404) {
    return new LlmError("NOT_FOUND", "接口路径或模型名不存在（404），请检查 baseUrl 末尾是否带 /v1", {
      status,
      detail: snippet,
    });
  }
  if (status === 410) {
    return new LlmError("NOT_FOUND", "该模型端点已下线（410 Gone）", {
      status,
      detail: snippet,
      retryable: false,
    });
  }
  if (status === 402) {
    return new LlmError("AUTH", "额度不足或该模型需要付费权限（402）", { status, detail: snippet, retryable: false });
  }
  if (status === 400) {
    return new LlmError("BAD_REQUEST", "请求参数被拒（400），常见原因：模型不支持该参数", {
      status,
      detail: snippet,
    });
  }
  if (status === 429) {
    return new LlmError("RATE_LIMIT", "触发限流（429）", { status, detail: snippet });
  }
  if (status >= 500) {
    return new LlmError("SERVER", `服务端错误（${status}）`, { status, detail: snippet });
  }
  return new LlmError("UNKNOWN", `请求失败（${status}）`, { status, detail: snippet });
}

/** 给用户看的人话 + 该怎么办 */
export function explainLlmError(err: unknown): { title: string; hint: string } {
  if (!(err instanceof LlmError)) {
    return { title: "未知错误", hint: String((err as Error)?.message ?? err) };
  }
  const map: Record<LlmErrorCode, { title: string; hint: string }> = {
    AUTH: { title: "密钥无效或额度不足", hint: "检查 API Key 是否填对、是否过期、是否与该 baseUrl 匹配；402 通常是额度或模型权限问题。" },
    NOT_FOUND: {
      title: "接口或模型不可用",
      hint: "404 检查 baseUrl（通常以 /v1 结尾）与模型名拼写；410 表示该模型已下线，请到设置里点「拉取模型」换一个。",
    },
    BAD_REQUEST: { title: "请求被拒", hint: "可能是该模型不支持 response_format，或 max_tokens 超限。" },
    RATE_LIMIT: { title: "限流", hint: "已自动退避重试；仍失败请降低并发或换模型。" },
    SERVER: { title: "服务端故障", hint: "对方 5xx，稍后重试；连续失败建议换供应商。" },
    TIMEOUT: { title: "超时", hint: "长章节生成容易超时，可调大超时或改用流式。" },
    NETWORK: { title: "网络不通", hint: "检查网络、代理、baseUrl 是否可达。" },
    ABORTED: { title: "已中断", hint: "用户主动取消。" },
    PARSE: { title: "返回不是合法 JSON", hint: "已尝试修复；仍失败说明模型不稳定，建议换 json 更强的模型。" },
    CONTEXT_OVERFLOW: { title: "上下文超限", hint: "调低章节预算或换更大窗口的模型。" },
    UNKNOWN: { title: "未知错误", hint: err.detail ?? err.message },
  };
  return map[err.code];
}
