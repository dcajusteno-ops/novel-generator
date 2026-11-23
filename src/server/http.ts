import { NextResponse } from "next/server";
import { LlmError, explainLlmError } from "@/core/llm/errors";

export interface ApiError {
  ok: false;
  error: { code: string; message: string; hint?: string; issues?: unknown };
}

export function ok<T>(data: T, init?: ResponseInit): NextResponse {
  return NextResponse.json({ ok: true, data }, init);
}

export function fail(
  code: string,
  message: string,
  status = 400,
  extra: { hint?: string; issues?: unknown } = {},
): NextResponse<ApiError> {
  return NextResponse.json({ ok: false, error: { code, message, ...extra } }, { status });
}

/** 统一兜底：把各种异常翻译成前端能直接展示的中文 */
export function handleError(err: unknown): NextResponse<ApiError> {
  if (err instanceof LlmError) {
    const e = explainLlmError(err);
    return fail(err.code, `${e.title}：${err.message}`, err.code === "AUTH" ? 401 : 502, {
      hint: e.hint,
    });
  }
  if ((err as { name?: string })?.name === "KbError") {
    const code = (err as { code?: string }).code ?? "KB_ERROR";
    return fail(code, (err as Error).message, 400);
  }
  if ((err as { name?: string })?.name === "CraftError") {
    const code = (err as { code?: string }).code ?? "CRAFT_ERROR";
    return fail(code, (err as Error).message, code === "CRAFT_DUPLICATE" ? 409 : 400);
  }
  const msg = (err as Error)?.message ?? String(err);
  if (/GATE_BLOCKED/.test(msg)) return fail("GATE_BLOCKED", msg, 409);
  if (/还缺：/.test(msg)) return fail("BRIEF_INCOMPLETE", msg, 422);
  return fail("INTERNAL", msg, 500);
}

export async function readJson<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}
