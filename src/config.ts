import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Loads `.env` files without overriding variables that are already set.
 * Looks in the Plenum install folder first (so hooks, which run from the
 * agent's project directory, still find it), then the current directory.
 */
export function loadEnv(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of [join(root, ".env"), resolve(".env")]) {
    if (!existsSync(file)) continue;
    try {
      process.loadEnvFile(file);
    } catch (err) {
      console.error(`plenum: could not read ${file}: ${(err as Error).message}`);
    }
  }
}

export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Copy .env.example to .env and add your Postgres connection string.",
    );
  }
  return url;
}
