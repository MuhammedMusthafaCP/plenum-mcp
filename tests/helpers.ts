import { PGlite } from "@electric-sql/pglite";
import type { Db, Queryable } from "../src/db.js";
import { Store } from "../src/store.js";

type Row = Record<string, unknown>;

async function run(
  target: Pick<PGlite, "query" | "exec">,
  sql: string,
  params: unknown[] = [],
): Promise<Row[]> {
  // Multi-statement SQL (migrations) is only allowed without parameters.
  if (params.length === 0) {
    const res = await target.exec(sql);
    return (res[res.length - 1]?.rows ?? []) as Row[];
  }
  return (await target.query(sql, params)).rows as Row[];
}

/** In-process real Postgres (PGlite) behind the same interface as PgDb. */
class PgliteDb implements Db {
  constructor(private pg: PGlite) {}

  query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return run(this.pg, sql, params) as Promise<T[]>;
  }

  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.pg.transaction((tx) =>
      fn({
        query: <R = Row>(sql: string, params: unknown[] = []) =>
          run(tx, sql, params) as Promise<R[]>,
      }),
    );
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}

let shared: Promise<{ db: PgliteDb; store: Store }> | undefined;

/** Store + db on a freshly emptied database (one PGlite instance per test file). */
export async function freshApp(): Promise<{ db: Db; store: Store }> {
  shared ??= (async () => {
    const db = new PgliteDb(new PGlite());
    return { db, store: await Store.create(db) };
  })();
  const { db, store } = await shared;
  await db.query(
    "TRUNCATE entries, runs, agents, api_keys RESTART IDENTITY CASCADE",
  );
  return { db, store };
}

export async function freshStore(): Promise<Store> {
  return (await freshApp()).store;
}
