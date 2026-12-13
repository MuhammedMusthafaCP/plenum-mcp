#!/usr/bin/env node
import { fileURLToPath } from "node:url";

// Subcommands load only what they need so hooks start fast.
const cmd = process.argv[2];

if (cmd === "hook") {
  const { runHook } = await import("./hook-cli.js");
  await runHook();
} else if (cmd === "hook-config") {
  const { printHookConfig } = await import("./hook-cli.js");
  printHookConfig(fileURLToPath(import.meta.url));
} else if (cmd === undefined || cmd === "serve") {
  await serve();
} else {
  console.error(`unknown command: ${cmd}\nusage: plenum-mcp [serve | hook | hook-config]`);
  process.exit(2);
}

async function serve(): Promise<void> {
  const [
    { StdioServerTransport },
    { createServer },
    { Store },
    { PgDb },
    { databaseUrl, loadEnv },
  ] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/stdio.js"),
    import("./server.js"),
    import("./store.js"),
    import("./db.js"),
    import("./config.js"),
  ]);
  // stdout is the MCP channel: log only to stderr.
  loadEnv();
  const store = await Store.create(new PgDb(databaseUrl()));
  const server = createServer(store);

  const shutdown = () => {
    void store.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  console.error("plenum: ready");
}
