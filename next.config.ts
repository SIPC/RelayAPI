import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingIncludes: {
    "/*": ["./scripts/observation-writer.mjs", "./scripts/dubias.mjs", "./vendor/dubias/*", "./bin/claude-transport", "./transport/licenses/*", "./transport/claude/LICENSE-CPA", "./transport/claude/NOTICE"],
  },
  serverExternalPackages: ["ws"],
  async rewrites() {
    return {
      beforeFiles: ["/v1/responses", "/backend-api/codex/responses"].map(source => ({
        source,
        has: [{ type: "header" as const, key: "upgrade", value: "websocket" }],
        destination: `http://127.0.0.1:30881${source}`,
      })),
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
