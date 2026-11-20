/**
 * 从模型输出里抢救 JSON。
 *
 * 实测最常见的三种坏输出：
 *   1. ```json {...} ``` 包了代码块
 *   2. 前面加了一句"好的，以下是..." 
 *   3. 输出被 max_tokens 截断，括号没闭合（长章纲最容易）
 *
 * 这里只做「能救则救」的机械修复，不猜语义。救不回来交给 zod 报错。
 */

export function stripFence(input: string): string {
  let s = input.trim();
  const fence = /^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?```$/;
  const m = s.match(fence);
  if (m) return m[1].trim();
  // 只有开头没结尾（被截断）
  if (/^```(?:json|JSON)?\s*\n/.test(s)) s = s.replace(/^```(?:json|JSON)?\s*\n/, "");
  return s.trim();
}

/** 从任意文本中取出第一个完整（或可补齐的）JSON 值 */
export function extractJson(input: string): string {
  const s = stripFence(input);
  const start = firstJsonStart(s);
  if (start < 0) return s;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let end = -1;

  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      stack.pop();
      if (stack.length === 0) {
        end = i;
        break;
      }
    }
  }

  if (end >= 0) return s.slice(start, end + 1);

  // 截断：补齐未闭合的字符串与括号
  let tail = s.slice(start);
  if (inString) tail += '"';
  // 去掉末尾悬空的逗号 / 冒号
  tail = tail.replace(/[,:\s]+$/, "");
  for (let i = stack.length - 1; i >= 0; i--) {
    tail += stack[i] === "{" ? "}" : "]";
  }
  return tail;
}

function firstJsonStart(s: string): number {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "{" || s[i] === "[") return i;
  }
  return -1;
}

/** 去掉对象/数组里最后一个尾逗号（JSON5 宽松写法） */
export function dropTrailingCommas(s: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      // 向后找下一个非空白字符
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") continue; // 丢
    }
    out += ch;
  }
  return out;
}

export type RepairResult<T> =
  | { ok: true; value: T; repaired: boolean }
  | { ok: false; raw: string; error: string };

/** 主入口：先直接 parse，失败再修复，仍失败返回原文供上层重试 */
export function parseJsonLoose<T = unknown>(input: string): RepairResult<T> {
  const direct = tryParse<T>(input);
  if (direct.ok) return { ok: true, value: direct.value, repaired: false };

  const extracted = extractJson(input);
  const p1 = tryParse<T>(extracted);
  if (p1.ok) return { ok: true, value: p1.value, repaired: true };

  const p2 = tryParse<T>(dropTrailingCommas(extracted));
  if (p2.ok) return { ok: true, value: p2.value, repaired: true };

  return { ok: false, raw: input, error: p1.error };
}

function tryParse<T>(s: string): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(s) as T };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
