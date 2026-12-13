import { databaseUrl, loadEnv } from "./config.js";
import { handleHook } from "./hook.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Remote mode: post the event to a hosted Plenum server (fast, no DB needed). */
async function sendRemote(raw: string, baseUrl: string): Promise<void> {
  const key = process.env.PLENUM_API_KEY;
  if (!key) throw new Error("PLENUM_URL is set but PLENUM_API_KEY is not");
  const res = await fetch(new URL("/ingest/claude-code", baseUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: raw,
    // Claude Code's SessionEnd hooks get only a few seconds in total.
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) throw new Error(`server responded ${res.status}`);
  const { stdout } = (await res.json()) as { stdout: string | null };
  if (stdout) process.stdout.write(stdout + "\n");
}

/**
 * Entry point for `plenum-mcp hook`. A hook must never break the agent:
 * every failure is logged to stderr and the process still exits 0.
 *
 * With PLENUM_URL set it posts to a hosted server; otherwise it writes
 * straight to the database in DATABASE_URL.
 */
export async function runHook(): Promise<void> {
  let close: (() => Promise<void>) | undefined;
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    loadEnv();
    const remote = process.env.PLENUM_URL;
    if (remote) {
      await sendRemote(raw, remote);
      return;
    }
    const [{ PgDb }, { Store }] = await Promise.all([
      import("./db.js"),
      import("./store.js"),
    ]);
    const store = await Store.create(new PgDb(databaseUrl()));
    close = () => store.close();
    const result = await handleHook(store, JSON.parse(raw));
    if (result.stdout) process.stdout.write(result.stdout + "\n");
  } catch (err) {
    console.error(`plenum hook: ${err instanceof Error ? err.message : err}`);
  } finally {
    await close?.();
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
