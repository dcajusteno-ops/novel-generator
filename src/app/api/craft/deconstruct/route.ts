import { requireLlm } from "@/core/config/store";
import {
  DECONSTRUCT_MAX_CHARS,
  craftJobDb,
  getCraftJob,
  listCraftJobs,
  requestCraftJobCancel,
  startDeconstruct,
  stripHtmlToText,
} from "@/core/craft/deconstruct";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

/** 拆书任务：列表（不带 jobId）或单任务进度（?jobId=） */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const jobId = url.searchParams.get("jobId") ?? "";
    const db = craftJobDb();
    if (jobId) {
      const job = getCraftJob(db, jobId);
      if (!job) return fail("NOT_FOUND", "拆书任务不存在", 404);
      return ok(job);
    }
    return ok({ jobs: listCraftJobs(db) });
  } catch (e) {
    return handleError(e);
  }
}

/** 开始拆书：正文可来自 text 或 url（抓公开网页），只存方法不存原文 */
export async function POST(req: Request) {
  try {
    const body = await readJson<Record<string, unknown>>(req);
    const db = craftJobDb();
    requireLlm(db);

    const title = String(body.title ?? "").trim();
    if (!title) return fail("BAD_REQUEST", "请先填参考书名");

    let text = typeof body.text === "string" ? body.text : "";
    const sourceUrl = typeof body.url === "string" ? body.url.trim() : "";
    let sourceLabel = typeof body.sourceLabel === "string" ? body.sourceLabel.trim() : "";

    if (!text.trim() && sourceUrl) {
      if (!/^https?:\/\//i.test(sourceUrl)) return fail("BAD_REQUEST", "链接必须以 http:// 或 https:// 开头");
      try {
        const res = await fetch(sourceUrl, {
          headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9" },
          signal: AbortSignal.timeout(20_000),
          redirect: "follow",
        });
        if (!res.ok) return fail("FETCH_FAILED", `抓取失败（HTTP ${res.status}）：可以改用「粘贴正文」`, 400);
        const html = await res.text();
        text = stripHtmlToText(html);
        sourceLabel = sourceLabel || sourceUrl;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return fail("FETCH_FAILED", `抓取失败：${msg}；可以直接粘贴正文`, 400);
      }
    }

    if (!text.trim()) return fail("BAD_REQUEST", "请粘贴正文，或提供一个可公开访问的链接");
    if (text.length > DECONSTRUCT_MAX_CHARS) {
      return fail(
        "TOO_LONG",
        `一次最多 ${DECONSTRUCT_MAX_CHARS} 字（约 ${Math.round(DECONSTRUCT_MAX_CHARS / 10000)} 万字），请按卷分批提交`,
      );
    }

    const jobId = startDeconstruct(db, {
      title,
      text,
      channel: typeof body.channel === "string" ? body.channel : "",
      genre: typeof body.genre === "string" ? body.genre : "",
      sourceLabel,
      maxBlocks: Number(body.maxBlocks) || undefined,
    });
    return ok({ jobId, note: "已开始拆书：只入库方法与证据位置，原文不落盘" });
  } catch (e) {
    return handleError(e);
  }
}

/** 取消拆书任务 */
export async function DELETE(req: Request) {
  try {
    const url = new URL(req.url);
    const jobId = url.searchParams.get("jobId") ?? "";
    if (!jobId) return fail("BAD_REQUEST", "缺少 jobId");
    const stopped = requestCraftJobCancel(craftJobDb(), jobId);
    return ok({ cancelled: stopped, note: stopped ? "已请求取消，当前块结束后停止" : "任务不在运行中" });
  } catch (e) {
    return handleError(e);
  }
}
