import pg from "pg";

/** Minimal database surface the store depends on. */
export interface Queryable {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
}

export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// COUNT(*) and bigserial columns come back as int8; our values fit in a double.
pg.types.setTypeParser(20, (v) => Number(v));

export class PgDb implements Db {
  private pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 10_000,
      // Serverless Postgres (Neon) can take a few seconds to wake up.
      connectionTimeoutMillis: 15_000,
    });
    this.pool.on("error", (err) => {
      console.error(`plenum: idle database client error: ${err.message}`);
    });
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const res = await this.pool.query(sql, params);
    return res.rows as T[];
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn({
        query: async <R = Record<string, unknown>>(
          sql: string,
          params: unknown[] = [],
        ) => (await client.query(sql, params)).rows as R[],
      });
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // connection already broken; the original error is more useful
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
