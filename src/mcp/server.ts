#!/usr/bin/env node
/**
 * MCP stdio 服务。
 *
 * 三条铁律：
 *  1. **stdout 只能走协议**。任何 console.log 都会让客户端解析失败，所以开头就把
 *     console.log/info/debug 全部重定向到 stderr。
 *  2. 零构建直跑 TS：`node src/mcp/server.ts`（Node 22.18+ 类型擦除）。
 *     因此整个 src/core 不许用 enum / namespace / 装饰器，import 必须带 .ts。
 *  3. 与 Web 进程共库：WAL + busy_timeout，写操作都在短事务里。
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TOOLS, VERSION } from "./tools.ts";

// 必须最先执行
console.log = console.error;
console.info = console.error;
console.debug = console.error;

const server = new McpServer({ name: "novel-generator", version: VERSION });

for (const t of TOOLS) {
  server.registerTool(
    t.name,
    {
      title: t.title,
      description: t.description,
      inputSchema: t.input,
    },
    async (args: Record<string, unknown>) => t.handler(args),
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[novel-generator] MCP stdio ready · v${VERSION} · ${TOOLS.length} tools`);
