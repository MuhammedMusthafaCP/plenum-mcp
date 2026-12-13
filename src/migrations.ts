import type { Db } from "./db.js";

export const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE agents (
        name text PRIMARY KEY,
        description text,
        created_at timestamptz NOT NULL
      );
      CREATE TABLE runs (
        seq bigserial PRIMARY KEY,
        run_id text NOT NULL UNIQUE,
        agent_name text NOT NULL REFERENCES agents(name),
        goal text NOT NULL,
        status text NOT NULL CHECK (status IN ('active','completed','failed')),
        started_at timestamptz NOT NULL,
        ended_at timestamptz,
        summary text,
        external_id text
      );
      CREATE INDEX idx_runs_agent ON runs(agent_name, seq);
      CREATE INDEX idx_runs_status ON runs(status, seq);
      CREATE UNIQUE INDEX idx_runs_external ON runs(external_id)
        WHERE external_id IS NOT NULL;
      CREATE TABLE entries (
        entry_id bigserial PRIMARY KEY,
        run_id text NOT NULL REFERENCES runs(run_id),
        kind text NOT NULL,
        content text NOT NULL,
        refs jsonb NOT NULL DEFAULT '[]',
        source text NOT NULL DEFAULT 'agent',
        created_at timestamptz NOT NULL
      );
      CREATE INDEX idx_entries_run ON entries(run_id, entry_id);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE api_keys (
        id bigserial PRIMARY KEY,
        key_hash text NOT NULL UNIQUE,
        key_prefix text NOT NULL,
        agent_name text NOT NULL,
        label text,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        revoked_at timestamptz
      );
    `,
  },
];

const LOCK_KEY = 727274; // arbitrary constant shared by all Plenum processes

/**
 * Applies pending migrations. Safe when many processes start at once: a
 * transaction-level advisory lock serializes them (this also works through
 * Neon's pooled endpoint, unlike session-level locks).
 */
export async function migrate(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
    await tx.query(
      `CREATE TABLE IF NOT EXISTS plenum_migrations (
         version int PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const done = new Set(
      (
        await tx.query<{ version: number }>(
          `SELECT version FROM plenum_migrations`,
        )
      ).map((r) => Number(r.version)),
    );
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await tx.query(m.sql);
      await tx.query(`INSERT INTO plenum_migrations (version) VALUES ($1)`, [
        m.version,
      ]);
    }
  });
}
