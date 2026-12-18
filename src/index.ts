import { startMcpServer } from "./mcp/server.js";

/** MCP stdio 入口：`node dist/index.js` 或 `tsx src/index.ts`。 */
startMcpServer().catch((e) => {
  console.error(e);
  process.exit(1);
});
