/**
 * SSE 工具。注意两点：
 * 1. 必须 `export const dynamic = 'force-dynamic'`，否则 Next 会尝试缓存
 * 2. 一定要有心跳，否则中间代理会在 60s 后掐断长任务
 */
export function sseResponse(run: (emit: (event: string, data: unknown) => void, signal: AbortSignal) => Promise<void>): Response {
  const encoder = new TextEncoder();
  const abort = new AbortController();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const emit = (event: string, data: unknown) => {
        send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const ping = setInterval(() => send(`: ping\n\n`), 15_000);

      try {
        await run(emit, abort.signal);
        emit("done", { ok: true });
      } catch (err) {
        const e = err as Error & { code?: string; hint?: string };
        emit("error", { message: e.message, code: e.code, hint: e.hint });
      } finally {
        clearInterval(ping);
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
