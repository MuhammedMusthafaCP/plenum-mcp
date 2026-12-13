#!/usr/bin/env node
import { fileURLToPath } from "node:url";

// Subcommands load only what they need so hooks start fast.
const cmd = process.argv[2];
const USAGE = `usage: plenum-mcp <command>

  serve                      MCP server over stdio (default)
  http                       MCP + hook ingest over HTTP (PORT, HOST env; needs API keys)
  keys create --agent NAME [--label TEXT]
  keys list
  keys revoke ID
  hook                       Claude Code hook handler (reads event JSON on stdin)
  hook-config                print the Claude Code hooks settings block`;

switch (cmd) {
  case "hook": {
    const { runHook } = await import("./hook-cli.js");
    await runHook();
    break;
  }
  case "hook-config": {
    const { printHookConfig } = await import("./hook-cli.js");
    printHookConfig(fileURLToPath(import.meta.url));
    break;
  }
  case undefined:
  case "serve":
    await serveStdio();
    break;
  case "http":
    await serveHttp();
    break;
  case "keys":
    await manageKeys(process.argv.slice(3));
    break;
  case "help":
  case "--help":
  case "-h":
    console.log(USAGE);
    break;
  default:
    console.error(`unknown command: ${cmd}\n\n${USAGE}`);
    process.exit(2);
}

async function openDb() {
  const [{ databaseUrl, loadEnv }, { PgDb }, { Store }] = await Promise.all([
    import("./config.js"),
    import("./db.js"),
    import("./store.js"),
  ]);
  loadEnv();
  const db = new PgDb(databaseUrl());
  const store = await Store.create(db);
  return { db, store };
}

async function serveStdio(): Promise<void> {
  const [{ StdioServerTransport }, { createServer }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/stdio.js"),
    import("./server.js"),
  ]);
  // stdout is the MCP channel: log only to stderr.
  const { store } = await openDb();
  const server = createServer(store);

  const shutdown = () => {
    void store.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  console.error("plenum: ready");
}

async function serveHttp(): Promise<void> {
  const [{ createHttpServer }, { ApiKeys }] = await Promise.all([
    import("./http.js"),
    import("./keys.js"),
  ]);
  const { db, store } = await openDb();
  const keys = new ApiKeys(db);
  const server = createHttpServer({
    store,
    keys,
    log: (line) => console.error(`plenum: ${line}`),
  });

  // Platforms like Render/Fly/Cloud Run set PORT. Bind publicly only on request.
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  console.error(`plenum: listening on http://${host}:${port} (MCP at /mcp)`);

  const shutdown = () => {
    server.close();
    void store.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function manageKeys(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const { ApiKeys } = await import("./keys.js");
  const { db, store } = await openDb();
  const keys = new ApiKeys(db);
  try {
    if (sub === "create") {
      const agent = flag("agent");
      if (!agent) {
        console.error("keys create requires --agent NAME");
        process.exitCode = 2;
        return;
      }
      const { id, key } = await keys.create(agent, flag("label"));
      console.log(`Created key #${id} for agent "${agent}". Copy it now; it cannot be shown again:\n\n${key}\n`);
    } else if (sub === "list") {
      const rows = await keys.list();
      if (rows.length === 0) console.log("No keys.");
      for (const k of rows) {
        console.log(
          `#${k.id}  ${k.key_prefix}…  agent=${k.agent_name}  ${k.label ? `label=${k.label}  ` : ""}` +
            `created=${k.created_at}  last_used=${k.last_used_at ?? "never"}${k.revoked_at ? `  REVOKED ${k.revoked_at}` : ""}`,
        );
      }
    } else if (sub === "revoke") {
      const id = Number(rest[0]);
      if (!Number.isInteger(id)) {
        console.error("keys revoke requires a numeric ID (see: keys list)");
        process.exitCode = 2;
        return;
      }
      console.log((await keys.revoke(id)) ? `Revoked key #${id}.` : `No active key #${id}.`);
    } else {
      console.error(USAGE);
      process.exitCode = 2;
    }
  } finally {
    await store.close();
  }
}
