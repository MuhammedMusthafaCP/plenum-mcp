import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function resolveDbPath(env = process.env): string {
  const p = env.PLENUM_DB ?? join(homedir(), ".plenum", "plenum.db");
  mkdirSync(dirname(p), { recursive: true });
  return p;
}
