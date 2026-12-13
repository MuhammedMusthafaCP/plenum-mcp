/**
 * Smoke test against the real database in DATABASE_URL (e.g. Neon).
 * Creates data under a unique `smoke-*` agent name and deletes it afterwards.
 * Run: npm run smoke:neon
 */
import { randomBytes } from "node:crypto";
import { databaseUrl, loadEnv } from "../src/config.js";
import { PgDb } from "../src/db.js";
import { Store } from "../src/store.js";

loadEnv();
let url: string;
try {
  url = databaseUrl();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const agent = `smoke-${randomBytes(4).toString("hex")}`;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};
async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const v = await fn();
  return [v, Math.round(performance.now() - t)];
}

// Two separate pools stand in for two separate agent processes.
const dbA = new PgDb(url);
const dbB = new PgDb(url);
try {
  const [storeA, tConnect] = await timed(() => Store.create(dbA));
  const storeB = await Store.create(dbB);
  check("connect + migrate", true, `${tConnect} ms`);

  const [{ run_id }, tStart] = await timed(() =>
    storeA.startRun({ agent_name: agent, goal: "smoke test", description: "temporary" }),
  );
  check("start_run", true, `${tStart} ms`);

  const [, tAdd] = await timed(() =>
    storeA.addEntry({ run_id, kind: "decision", content: "Using JWT", refs: ["a.ts"] }),
  );
  check("add_entry", true, `${tAdd} ms`);

  // Read from the *other* pool: proves data is shared, not process-local.
  const [seen, tRead] = await timed(() => storeB.getEntries({ run_id }));
  check(
    "other connection sees the entry",
    seen.items.length === 1 && seen.items[0].content === "Using JWT" && seen.items[0].refs[0] === "a.ts",
    `${tRead} ms`,
  );
  check("timestamps are ISO strings", /^\d{4}-\d\d-\d\dT.*Z$/.test(seen.items[0].created_at));

  // Concurrent writers from both pools.
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      (i % 2 ? storeA : storeB).addEntry({ run_id, kind: "note", content: `n${i}` }),
    ),
  );
  const all = await storeA.allEntries(run_id);
  const ids = new Set(all.map((e) => e.entry_id));
  check("20 concurrent writes from 2 connections, none lost", all.length === 21 && ids.size === 21, `${all.length} entries`);

  // Session-run race: many callers, one run.
  const ext = `smoke-session-${agent}`;
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      (i % 2 ? storeA : storeB).ensureRun({ external_id: ext, agent_name: agent, goal: "race" }),
    ),
  );
  check("ensureRun race yields one run", new Set(results.map((r) => r.run_id)).size === 1 && results.filter((r) => r.created).length === 1);

  const hits = await storeB.search({ query: "jwt", agent_name: agent });
  check("search (case-insensitive)", hits.length === 1);

  await storeA.endRun({ run_id, status: "completed", summary: "smoke done" });
  const run = await storeB.getRun(run_id);
  check("end_run visible to other connection", run.status === "completed" && run.summary === "smoke done" && run.entry_count === 21);

  const agents = await storeA.listAgents();
  const me = agents.find((a) => a.name === agent);
  check("list_agents counts", !!me && me.runs.completed === 1 && me.runs.active === 1);
} catch (err) {
  failures++;
  console.error(`FAIL  unexpected error: ${(err as Error).message}`);
} finally {
  // Cleanup: remove everything created by this run.
  try {
    await dbA.query(`DELETE FROM entries WHERE run_id IN (SELECT run_id FROM runs WHERE agent_name = $1)`, [agent]);
    await dbA.query(`DELETE FROM runs WHERE agent_name = $1`, [agent]);
    await dbA.query(`DELETE FROM agents WHERE name = $1`, [agent]);
    console.log(`cleaned up ${agent}`);
  } catch (err) {
    console.error(`cleanup failed for ${agent}: ${(err as Error).message}`);
  }
  await dbA.close();
  await dbB.close();
}
console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
