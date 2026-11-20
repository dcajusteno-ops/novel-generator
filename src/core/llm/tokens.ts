/**
 * Token 估算（没有 tiktoken，也不该引）。
 *
 * 中文按 0.65 token/字，拉丁按 3.6 字符/token —— 对 DeepSeek/Qwen/GLM 都在 ±12% 内，
 * 足够做上下文预算，不用于计费。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x20000 && code <= 0x2fa1f)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 0.65 + other / 3.6);
}

export function countCjk(text: string): number {
  let n = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x20000 && code <= 0x2fa1f)
    ) {
      n++;
    }
  }
  return n;
}

/** 含标点的字符数（番茄/起点后台口径），用于和平台字数对齐 */
export function countPlatformChars(text: string): number {
  return text.replace(/\s/g, "").length;
}
