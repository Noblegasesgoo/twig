import { openDb } from "./storage/db.js";
import { Repositories } from "./storage/repositories.js";
import { startMcpServer } from "./mcp/server.js";

/** MCP stdio 入口：`node dist/index.js` 或 `tsx src/index.ts`。 */
const db = openDb();
startMcpServer(new Repositories(db)).catch((e) => {
  console.error(e);
  process.exit(1);
});
