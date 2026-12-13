import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";

export const ENTRY_KINDS = [
  "progress",
  "decision",
  "file_change",
  "blocker",
  "output",
  "note",
] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
export type RunStatus = "active" | "completed" | "failed";

export const LIMITS = {
  nameMax: 64,
  descriptionMax: 500,
  goalMax: 500,
  contentMax: 10_000,
  summaryMax: 5_000,
  refsMax: 50,
  refMax: 500,
  defaultPage: 20,
  maxPage: 100,
} as const;

export type ErrorCode =
  | "invalid_input"
  | "run_not_found"
  | "run_already_ended";

export class PlenumError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlenumError";
  }
}

export interface AgentInfo {
  name: string;
  description: string | null;
  created_at: string;
  runs: { active: number; completed: number; failed: number };
  last_activity: string;
}

export type EntrySource = "agent" | "hook";

export interface RunInfo {
  run_id: string;
  agent_name: string;
  goal: string;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
}

export interface RunDetail extends RunInfo {
  summary: string | null;
  entry_count: number;
}

export interface EntryInfo {
  entry_id: number;
  run_id: string;
  kind: EntryKind;
  content: string;
  refs: string[];
  source: EntrySource;
  created_at: string;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface SearchHit {
  type: "entry" | "run_summary";
  run_id: string;
  agent_name: string;
  entry_id?: number;
  kind?: EntryKind;
  text: string;
  created_at: string;
}

const NAME_RE = /^[a-z0-9_-]+$/;

function fail(code: ErrorCode, message: string): never {
  throw new PlenumError(code, message);
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return LIMITS.defaultPage;
  if (!Number.isInteger(limit) || limit < 1) {
    fail("invalid_input", "limit must be a positive integer");
  }
  return Math.min(limit, LIMITS.maxPage);
}

function parseCursor(cursor: string | undefined): number | undefined {
  if (cursor === undefined) return undefined;
  const n = Number(cursor);
  if (!Number.isInteger(n) || n < 0) fail("invalid_input", "invalid cursor");
  return n;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export class Store {
  private db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        name TEXT PRIMARY KEY,
        description TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL UNIQUE,
        agent_name TEXT NOT NULL REFERENCES agents(name),
        goal TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','completed','failed')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        summary TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_agent ON runs(agent_name, seq);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, seq);
      CREATE TABLE IF NOT EXISTS entries (
        entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        refs TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entries_run ON entries(run_id, entry_id);
    `);

    // v1: link runs to an external session (hooks) and tag entry source.
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version < 1) {
      const upgrade = this.db.transaction(() => {
        const has = (table: string, col: string) =>
          (
            this.db.pragma(`table_info(${table})`) as Array<{ name: string }>
          ).some((c) => c.name === col);
        if (!has("runs", "external_id")) {
          this.db.exec(`ALTER TABLE runs ADD COLUMN external_id TEXT`);
        }
        if (!has("entries", "source")) {
          this.db.exec(
            `ALTER TABLE entries ADD COLUMN source TEXT NOT NULL DEFAULT 'agent'`,
          );
        }
        this.db.exec(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_external
             ON runs(external_id) WHERE external_id IS NOT NULL`,
        );
        this.db.pragma("user_version = 1");
      });
      upgrade();
    }
  }

  // ---------- writes ----------

  startRun(input: {
    agent_name: string;
    goal: string;
    description?: string;
    /** Links the run to an outside session (e.g. a Claude Code session id). */
    external_id?: string;
  }): { run_id: string } {
    const name = input.agent_name;
    if (
      typeof name !== "string" ||
      name.length < 1 ||
      name.length > LIMITS.nameMax ||
      !NAME_RE.test(name)
    ) {
      fail(
        "invalid_input",
        `agent_name must be 1-${LIMITS.nameMax} chars of lowercase letters, digits, '-' or '_'`,
      );
    }
    const goal = input.goal?.trim();
    if (!goal || goal.length > LIMITS.goalMax) {
      fail("invalid_input", `goal is required, max ${LIMITS.goalMax} chars`);
    }
    if (
      input.description !== undefined &&
      input.description.length > LIMITS.descriptionMax
    ) {
      fail(
        "invalid_input",
        `description max ${LIMITS.descriptionMax} chars`,
      );
    }

    const now = new Date().toISOString();
    const run_id = randomUUID();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO agents (name, description, created_at) VALUES (?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             description = COALESCE(excluded.description, agents.description)`,
        )
        .run(name, input.description ?? null, now);
      this.db
        .prepare(
          `INSERT INTO runs (run_id, agent_name, goal, status, started_at, external_id)
           VALUES (?, ?, ?, 'active', ?, ?)`,
        )
        .run(run_id, name, goal, now, input.external_id ?? null);
    });
    tx();
    return { run_id };
  }

  addEntry(input: {
    run_id: string;
    kind: string;
    content: string;
    refs?: string[];
    source?: EntrySource;
  }): { entry_id: number } {
    if (!(ENTRY_KINDS as readonly string[]).includes(input.kind)) {
      fail("invalid_input", `kind must be one of: ${ENTRY_KINDS.join(", ")}`);
    }
    if (!input.content || input.content.length > LIMITS.contentMax) {
      fail(
        "invalid_input",
        `content is required, max ${LIMITS.contentMax} chars`,
      );
    }
    const refs = input.refs ?? [];
    if (
      refs.length > LIMITS.refsMax ||
      refs.some((r) => typeof r !== "string" || r.length > LIMITS.refMax)
    ) {
      fail(
        "invalid_input",
        `refs: max ${LIMITS.refsMax} strings of up to ${LIMITS.refMax} chars`,
      );
    }

    const tx = this.db.transaction(() => {
      this.requireActiveRun(input.run_id);
      const res = this.db
        .prepare(
          `INSERT INTO entries (run_id, kind, content, refs, created_at, source)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.run_id,
          input.kind,
          input.content,
          JSON.stringify(refs),
          new Date().toISOString(),
          input.source ?? "agent",
        );
      return Number(res.lastInsertRowid);
    });
    return { entry_id: tx() };
  }

  endRun(input: {
    run_id: string;
    status: string;
    summary: string;
  }): { run_id: string; status: RunStatus } {
    if (input.status !== "completed" && input.status !== "failed") {
      fail("invalid_input", "status must be 'completed' or 'failed'");
    }
    const summary = input.summary?.trim();
    if (!summary || summary.length > LIMITS.summaryMax) {
      fail(
        "invalid_input",
        `summary is required, max ${LIMITS.summaryMax} chars`,
      );
    }
    const status = input.status;
    const tx = this.db.transaction(() => {
      this.requireActiveRun(input.run_id);
      this.db
        .prepare(
          `UPDATE runs SET status = ?, summary = ?, ended_at = ? WHERE run_id = ?`,
        )
        .run(status, summary, new Date().toISOString(), input.run_id);
    });
    tx();
    return { run_id: input.run_id, status };
  }

  /**
   * Idempotent run lookup/creation keyed by an external session id.
   * Safe to call from concurrent processes (unique index on external_id).
   */
  ensureRun(input: {
    external_id: string;
    agent_name: string;
    goal: string;
    description?: string;
  }): { run_id: string; created: boolean } {
    const find = () =>
      this.db
        .prepare(`SELECT run_id FROM runs WHERE external_id = ?`)
        .get(input.external_id) as { run_id: string } | undefined;
    const existing = find();
    if (existing) return { run_id: existing.run_id, created: false };
    try {
      return { ...this.startRun(input), created: true };
    } catch (err) {
      // Lost a race against another process creating the same session run.
      const raced = find();
      if (raced) return { run_id: raced.run_id, created: false };
      throw err;
    }
  }

  /** Ends a run only if it is still active. Returns whether it ended it. */
  endRunIfActive(input: {
    run_id: string;
    status: "completed" | "failed";
    summary: string;
  }): boolean {
    const row = this.db
      .prepare(`SELECT status FROM runs WHERE run_id = ?`)
      .get(input.run_id) as { status: RunStatus } | undefined;
    if (!row || row.status !== "active") return false;
    try {
      this.endRun(input);
      return true;
    } catch (err) {
      if (err instanceof PlenumError && err.code === "run_already_ended") {
        return false;
      }
      throw err;
    }
  }

  /**
   * Latest run linked to a session. Resumed sessions get extra runs with
   * external ids `<base>#1`, `<base>#2`, ...
   */
  findLatestRunByExternalBase(
    base: string,
  ): { run_id: string; status: RunStatus; external_id: string } | undefined {
    return this.db
      .prepare(
        `SELECT run_id, status, external_id FROM runs
         WHERE external_id = ? OR external_id LIKE ? ESCAPE '\\'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(base, `${escapeLike(base)}#%`) as
      | { run_id: string; status: RunStatus; external_id: string }
      | undefined;
  }

  /** All entries of a run (internal use, e.g. building summaries). */
  allEntries(run_id: string): EntryInfo[] {
    const out: EntryInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = this.getEntries({ run_id, limit: LIMITS.maxPage, cursor });
      out.push(...page.items);
      cursor = page.next_cursor ?? undefined;
    } while (cursor && out.length < 5000);
    return out;
  }

  private requireActiveRun(run_id: string): void {
    const row = this.db
      .prepare(`SELECT status FROM runs WHERE run_id = ?`)
      .get(run_id) as { status: RunStatus } | undefined;
    if (!row) fail("run_not_found", `no run with id ${run_id}`);
    if (row.status !== "active") {
      fail("run_already_ended", `run ${run_id} is already ${row.status}`);
    }
  }

  // ---------- reads ----------

  listAgents(): AgentInfo[] {
    const rows = this.db
      .prepare(
        `SELECT a.name, a.description, a.created_at,
          COALESCE(SUM(r.status = 'active'), 0) AS active,
          COALESCE(SUM(r.status = 'completed'), 0) AS completed,
          COALESCE(SUM(r.status = 'failed'), 0) AS failed,
          MAX(
            a.created_at,
            COALESCE(MAX(r.started_at), a.created_at),
            COALESCE(MAX(r.ended_at), a.created_at),
            COALESCE((SELECT MAX(e.created_at) FROM entries e
                      JOIN runs r2 ON r2.run_id = e.run_id
                      WHERE r2.agent_name = a.name), a.created_at)
          ) AS last_activity
         FROM agents a LEFT JOIN runs r ON r.agent_name = a.name
         GROUP BY a.name
         ORDER BY last_activity DESC`,
      )
      .all() as Array<{
      name: string;
      description: string | null;
      created_at: string;
      active: number;
      completed: number;
      failed: number;
      last_activity: string;
    }>;
    return rows.map((r) => ({
      name: r.name,
      description: r.description,
      created_at: r.created_at,
      runs: { active: r.active, completed: r.completed, failed: r.failed },
      last_activity: r.last_activity,
    }));
  }

  listRuns(opts: {
    agent_name?: string;
    status?: RunStatus;
    limit?: number;
    cursor?: string;
  }): Page<RunInfo> {
    const limit = clampLimit(opts.limit);
    const cursor = parseCursor(opts.cursor);
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.agent_name !== undefined) {
      where.push("agent_name = ?");
      params.push(opts.agent_name);
    }
    if (opts.status !== undefined) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (cursor !== undefined) {
      where.push("seq < ?");
      params.push(cursor);
    }
    const rows = this.db
      .prepare(
        `SELECT seq, run_id, agent_name, goal, status, started_at, ended_at
         FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""}
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as Array<RunInfo & { seq: number }>;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      items: page.map(({ seq: _seq, ...r }) => r),
      next_cursor: hasMore ? String(page[page.length - 1].seq) : null,
    };
  }

  getRun(run_id: string): RunDetail {
    const row = this.db
      .prepare(
        `SELECT r.run_id, r.agent_name, r.goal, r.status, r.started_at,
                r.ended_at, r.summary,
                (SELECT COUNT(*) FROM entries e WHERE e.run_id = r.run_id) AS entry_count
         FROM runs r WHERE r.run_id = ?`,
      )
      .get(run_id) as RunDetail | undefined;
    if (!row) fail("run_not_found", `no run with id ${run_id}`);
    return row;
  }

  getEntries(opts: {
    run_id: string;
    kind?: EntryKind;
    since?: string;
    limit?: number;
    cursor?: string;
  }): Page<EntryInfo> {
    const limit = clampLimit(opts.limit);
    const cursor = parseCursor(opts.cursor);
    this.getRun(opts.run_id); // existence check
    const where = ["run_id = ?"];
    const params: unknown[] = [opts.run_id];
    if (opts.kind !== undefined) {
      where.push("kind = ?");
      params.push(opts.kind);
    }
    if (opts.since !== undefined) {
      if (Number.isNaN(Date.parse(opts.since))) {
        fail("invalid_input", "since must be an ISO timestamp");
      }
      where.push("created_at > ?");
      params.push(new Date(opts.since).toISOString());
    }
    if (cursor !== undefined) {
      where.push("entry_id > ?");
      params.push(cursor);
    }
    const rows = this.db
      .prepare(
        `SELECT entry_id, run_id, kind, content, refs, source, created_at
         FROM entries WHERE ${where.join(" AND ")}
         ORDER BY entry_id ASC LIMIT ?`,
      )
      .all(...params, limit + 1) as Array<
      Omit<EntryInfo, "refs"> & { refs: string }
    >;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({ ...r, refs: JSON.parse(r.refs) as string[] })),
      next_cursor: hasMore ? String(page[page.length - 1].entry_id) : null,
    };
  }

  search(opts: {
    query: string;
    agent_name?: string;
    kind?: EntryKind;
    limit?: number;
  }): SearchHit[] {
    const q = opts.query?.trim();
    if (!q) fail("invalid_input", "query is required");
    const limit = clampLimit(opts.limit);
    const like = `%${escapeLike(q)}%`;

    const entryWhere = ["e.content LIKE ? ESCAPE '\\'"];
    const entryParams: unknown[] = [like];
    if (opts.agent_name !== undefined) {
      entryWhere.push("r.agent_name = ?");
      entryParams.push(opts.agent_name);
    }
    if (opts.kind !== undefined) {
      entryWhere.push("e.kind = ?");
      entryParams.push(opts.kind);
    }
    const entries = this.db
      .prepare(
        `SELECT e.entry_id, e.run_id, r.agent_name, e.kind, e.content, e.created_at
         FROM entries e JOIN runs r ON r.run_id = e.run_id
         WHERE ${entryWhere.join(" AND ")}
         ORDER BY e.entry_id DESC LIMIT ?`,
      )
      .all(...entryParams, limit) as Array<{
      entry_id: number;
      run_id: string;
      agent_name: string;
      kind: EntryKind;
      content: string;
      created_at: string;
    }>;

    let summaries: Array<{
      run_id: string;
      agent_name: string;
      summary: string;
      ended_at: string;
    }> = [];
    if (opts.kind === undefined) {
      const runWhere = ["summary LIKE ? ESCAPE '\\'"];
      const runParams: unknown[] = [like];
      if (opts.agent_name !== undefined) {
        runWhere.push("agent_name = ?");
        runParams.push(opts.agent_name);
      }
      summaries = this.db
        .prepare(
          `SELECT run_id, agent_name, summary, ended_at FROM runs
           WHERE ${runWhere.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
        )
        .all(...runParams, limit) as typeof summaries;
    }

    const hits: SearchHit[] = [
      ...summaries.map((s) => ({
        type: "run_summary" as const,
        run_id: s.run_id,
        agent_name: s.agent_name,
        text: s.summary,
        created_at: s.ended_at,
      })),
      ...entries.map((e) => ({
        type: "entry" as const,
        run_id: e.run_id,
        agent_name: e.agent_name,
        entry_id: e.entry_id,
        kind: e.kind,
        text: e.content,
        created_at: e.created_at,
      })),
    ];
    hits.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    return hits.slice(0, limit);
  }
}
