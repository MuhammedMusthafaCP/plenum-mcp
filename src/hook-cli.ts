import { databaseUrl, loadEnv } from "./config.js";
import { PgDb } from "./db.js";
import { handleHook } from "./hook.js";
import { Store } from "./store.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Entry point for `plenum-mcp hook`. A hook must never break the agent:
 * every failure is logged to stderr and the process still exits 0.
 */
export async function runHook(): Promise<void> {
  let store: Store | undefined;
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    loadEnv();
    store = await Store.create(new PgDb(databaseUrl()));
    const result = await handleHook(store, JSON.parse(raw));
    if (result.stdout) process.stdout.write(result.stdout + "\n");
  } catch (err) {
    console.error(`plenum hook: ${err instanceof Error ? err.message : err}`);
  } finally {
    await store?.close();
  }
}

/** Prints a ready-to-use Claude Code `hooks` settings block. */
export function printHookConfig(entryScript: string): void {
  const command = `node ${JSON.stringify(entryScript)} hook`;
  const h = (timeout: number) => [{ type: "command", command, timeout }];
  const config = {
    hooks: {
      SessionStart: [{ hooks: h(10) }],
      PostToolUse: [{ matcher: "Write|Edit|MultiEdit|Bash", hooks: h(10) }],
      PostToolUseFailure: [{ matcher: "Bash", hooks: h(10) }],
      SessionEnd: [{ hooks: h(5) }],
    },
  };
  console.log(JSON.stringify(config, null, 2));
}
