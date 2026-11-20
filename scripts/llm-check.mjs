#!/usr/bin/env node
/**
 * LLM 客户端的行为测试：用本地假服务模拟供应商的各种脾气。
 *   node scripts/llm-check.mjs
 *
 * 重点验两件事：
 *  1. JSON 模式降级链——供应商不接受 response_format 时要能自动去参重发（NVIDIA NIM 这类聚合端点常见）
 *  2. 错误分类——401/400/截断 JSON 要给出不同的、可操作的错误
 */
import http from "node:http";

let pass = 0;
let failN = 0;
const ok = (m) => {
  pass++;
  console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
};
const bad = (m) => {
  failN++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${m}`);
};

const { chat } = await import("../src/core/llm/client.ts");
const { LlmError } = await import("../src/core/llm/errors.ts");
const { parseJsonLoose } = await import("../src/core/llm/jsonRepair.ts");

// ---- 假供应商 ----
let mode = "ok";
const seen = [];
const hung = [];

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/mode") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      mode = JSON.parse(body).mode;
      res.writeHead(200).end("ok");
    });
    return;
  }
  if (req.url?.endsWith("/chat/completions")) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      seen.push(parsed);

      if (mode === "auth") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
      if (mode === "rejectJson" && parsed.response_format) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: response_format" } }));
        return;
      }
      if (mode === "hangBody") {
        // 先回 200 和半个 body，然后挂住——模拟 NVIDIA 端点/推理模型排队
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"choices":[');
        hung.push(res);
        return;
      }
      if (mode === "truncate") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: '好的，这是结果：\n```json\n{"a": 1, "b": [1,2' }, finish_reason: "length" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
            model: parsed.model,
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "可用" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 4 },
          model: parsed.model,
        }),
      );
    });
    return;
  }
  res.writeHead(404).end();
});

await new Promise((r) => server.listen(3999, "127.0.0.1", r));

const cfg = {
  profileId: "custom",
  baseUrl: "http://127.0.0.1:3999/v1",
  apiKey: "test-key",
  model: "test-model",
  writerModel: "",
  stageModels: {},
  stageRoles: {},
  maxContext: 128000,
  caps: { jsonObject: true, jsonSchema: false, stream: true, prefixCache: false, temperatureLocked: false, tools: false },
  temperature: { text: 0.85, json: 0.4 },
};

try {
  console.log("\n=== 1. 正常调用 ===");
  {
    mode = "ok";
    seen.length = 0;
    const r = await chat(cfg, { messages: [{ role: "user", content: "hi" }], maxTokens: 8 });
    if (r.text === "可用" && seen.length === 1) ok(`一次成功，返回「${r.text}」`);
    else bad(`异常：${r.text} / 请求数 ${seen.length}`);
  }

  console.log("\n=== 2. JSON 模式降级（关键）===");
  {
    mode = "rejectJson";
    seen.length = 0;
    const r = await chat(cfg, { messages: [{ role: "user", content: "给个 json" }], json: true });
    const firstHad = Boolean(seen[0]?.response_format);
    const secondHad = Boolean(seen[1]?.response_format);
    if (r.text === "可用" && seen.length === 2 && firstHad && !secondHad)
      ok("首个请求带 response_format 被 400 拒绝 → 自动去参重发成功");
    else bad(`降级链异常：请求数 ${seen.length}，首含=${firstHad}，次含=${secondHad}`);
  }

  console.log("\n=== 3. 错误分类 ===");
  {
    mode = "auth";
    seen.length = 0;
    try {
      await chat(cfg, { messages: [{ role: "user", content: "hi" }] });
      bad("401 竟然没抛错");
    } catch (e) {
      if (e instanceof LlmError && e.code === "AUTH") ok(`401 归为 AUTH：${e.message}`);
      else bad(`错误分类不对：${e.code ?? e.message}`);
    }
  }

  console.log("\n=== 4. 截断 JSON 的抢救 ===");
  {
    mode = "truncate";
    const r = await chat(cfg, { messages: [{ role: "user", content: "json" }], json: true });
    const p = parseJsonLoose(r.text);
    if (p.ok && p.repaired) ok(`截断的 \`\`\`json 代码块被修复为合法 JSON：${JSON.stringify(p.value)}`);
    else bad(`修复失败：${JSON.stringify(p).slice(0, 160)}`);
  }

  console.log("\n=== 5. 不改温度的模型也不该崩 ===");
  {
    mode = "ok";
    seen.length = 0;
    const noTemp = { ...cfg, caps: { ...cfg.caps, temperatureLocked: true } };
    await chat(noTemp, { messages: [{ role: "user", content: "hi" }] });
    if (seen[0]?.temperature === undefined) ok("temperatureLocked 时请求体不含 temperature");
    else bad(`仍然带了 temperature=${seen[0]?.temperature}`);
  }

  console.log("\n=== 6. 分阶段模型 ===");
  {
    mode = "ok";
    seen.length = 0;
    const staged = {
      ...cfg,
      stageModels: { overview: "stage-overview", chapter: "stage-chapter" },
      stageRoles: { overview: "你是总览策划" },
    };
    await chat(staged, { messages: [{ role: "user", content: "hi" }], stage: "overview.core" });
    await chat(staged, { messages: [{ role: "user", content: "hi" }], stage: "chapter.write.7" });
    await chat(staged, { messages: [{ role: "user", content: "hi" }], stage: "trends.男频" });
    await chat(staged, { messages: [{ role: "user", content: "hi" }], stage: "overview.core", model: "explicit-model" });
    await chat(staged, {
      messages: [
        { role: "system", content: "默认系统提示" },
        { role: "user", content: "hi" },
      ],
      stage: "overview.core",
    });
    const got = seen.map((s) => s.model);
    const roleMsg = seen[4]?.messages?.[0]?.content ?? "";
    const roleOk = roleMsg.startsWith("【角色/职责】你是总览策划") && roleMsg.includes("默认系统提示");
    if (
      got[0] === "stage-overview" &&
      got[1] === "stage-chapter" &&
      got[2] === "test-model" &&
      got[3] === "explicit-model" &&
      roleOk
    )
      ok(`总览→${got[0]}｜正文→${got[1]}｜未配置阶段→${got[2]}｜显式覆盖→${got[3]}｜身份注入正常`);
    else bad(`分阶段模型/身份异常：${JSON.stringify({ got, roleMsg })}`);
  }
  console.log("\n=== 7. 响应体挂起也必须超时 ===");
  {
    mode = "hangBody";
    seen.length = 0;
    const t = Date.now();
    try {
      await chat(cfg, { messages: [{ role: "user", content: "hi" }], timeoutMs: 800 });
      bad("响应体挂起竟然没有超时");
    } catch (e) {
      const ms = Date.now() - t;
      if (e instanceof LlmError && e.code === "TIMEOUT" && ms < 5000)
        ok(`响应体挂起在 ${ms}ms 内归为 TIMEOUT（定时器覆盖到 body）`);
      else bad(`超时分类不对：${e.code ?? e.message}，${ms}ms`);
    }
  }
} finally {
  for (const r of hung) {
    try {
      r.destroy();
    } catch {
      /* ignore */
    }
  }
  server.closeAllConnections?.();
  server.close();
}

console.log(`\n${failN === 0 ? `\x1b[32m全部通过（${pass} 项）\x1b[0m` : `\x1b[31m${failN} 项失败\x1b[0m`}\n`);
process.exit(failN === 0 ? 0 : 1);
