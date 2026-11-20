const nextConfig = {
  reactStrictMode: true,
  // core 内部一律用显式 .ts 后缀 import（为了 MCP 能 `node src/mcp/server.ts` 直跑），
  // 这里显式声明扩展名别名，避免打包器把它当成未知扩展。
  webpack: (config: { resolve: { extensionAlias?: Record<string, string[]> } }) => {
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"],
      ".ts": [".ts"],
      ".tsx": [".tsx"],
    };
    return config;
  },
  experimental: {
    // node:sqlite / fs 只能在 node runtime 用
    serverActions: { bodySizeLimit: "4mb" },
  },
};

export default nextConfig;
