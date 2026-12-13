import { randomUUID } from "node:crypto";
import type { Db, Queryable } from "./db.js";
import { migrate } from "./migrations.js";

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
export type EntrySource = "agent" | "hook";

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
  | "run_already_ended"
  | "forbidden";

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

export function isValidAgentName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length >= 1 &&
    name.length <= LIMITS.nameMax &&
    NAME_RE.test(name)
  );
}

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

const iso = (v: unknown): string =>
  v instanceof Date ? v.toISOString() : String(v);
const isoOrNull = (v: unknown): string | null =>
  v === null || v === undefined ? null : iso(v);

type RunRow = {
  run_id: string;
  agent_name: string;
  goal: string;
  status: RunStatus;
  started_at: unknown;
  ended_at: unknown;
};

const mapRun = (r: RunRow): RunInfo => ({
  run_id: r.run_id,
  agent_name: r.agent_name,
  goal: r.goal,
  status: r.status,
  started_at: iso(r.started_at),
  ended_at: isoOrNull(r.ended_at),
});

/** Collects positional parameters so dynamic WHERE clauses stay readable. */
class Params {
  values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

export class Store {
  private constructor(private db: Db) {}

  /** Opens the store, applying any pending migrations. */
  static async create(db: Db): Promise<Store> {
    await migrate(db);
    return new Store(db);
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  // ---------- writes ----------

  async startRun(input: {
    agent_name: string;
    goal: string;
    description?: string;
    /** Links the run to an outside session (e.g. a Claude Code session id). */
    external_id?: string;
  }): Promise<{ run_id: string }> {
    const name = input.agent_name;
    if (!isValidAgentName(name)) {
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
      fail("invalid_input", `description max ${LIMITS.descriptionMax} chars`);
    }

    const run_id = randomUUID();
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO agents (name, description, created_at)
         VALUES ($1, $2, clock_timestamp())
         ON CONFLICT (name) DO UPDATE SET
           description = COALESCE(EXCLUDED.description, agents.description)`,
        [name, input.description ?? null],
      );
      await tx.query(
        `INSERT INTO runs (run_id, agent_name, goal, status, started_at, external_id)
         VALUES ($1, $2, $3, 'active', clock_timestamp(), $4)`,
        [run_id, name, goal, input.external_id ?? null],
      );
    });
    return { run_id };
  }

  async addEntry(input: {
    run_id: string;
    kind: string;
    content: string;
    refs?: string[];
    source?: EntrySource;
  }): Promise<{ entry_id: number }> {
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

    const entry_id = await this.db.transaction(async (tx) => {
      // Lock the run row so a concurrent end_run cannot slip in between the
      // status check and the insert.
      await this.requireActiveRun(tx, input.run_id, true);
      const rows = await tx.query<{ entry_id: number }>(
        `INSERT INTO entries (run_id, kind, content, refs, source, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, clock_timestamp())
         RETURNING entry_id`,
        [
          input.run_id,
          input.kind,
          input.content,
          JSON.stringify(refs),
          input.source ?? "agent",
        ],
      );
      return Number(rows[0].entry_id);
    });
    return { entry_id };
  }

  private validateEnd(input: { status: string; summary: string }): {
    status: "completed" | "failed";
    summary: string;
  } {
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
    return { status: input.status, summary };
  }

  async endRun(input: {
    run_id: string;
    status: string;
    summary: string;
  }): Promise<{ run_id: string; status: RunStatus }> {
    const { status, summary } = this.validateEnd(input);
    await this.db.transaction(async (tx) => {
      await this.requireActiveRun(tx, input.run_id, true);
      await tx.query(
        `UPDATE runs SET status = $1, summary = $2, ended_at = clock_timestamp()
         WHERE run_id = $3`,
        [status, summary, input.run_id],
      );
    });
    return { run_id: input.run_id, status };
  }

  /** Ends a run only if it is still active. Returns whether it ended it. */
  async endRunIfActive(input: {
    run_id: string;
    status: "completed" | "failed";
    summary: string;
  }): Promise<boolean> {
    const { status, summary } = this.validateEnd(input);
    const rows = await this.db.query(
      `UPDATE runs SET status = $1, summary = $2, ended_at = clock_timestamp()
       WHERE run_id = $3 AND status = 'active' RETURNING run_id`,
      [status, summary, input.run_id],
    );
    return rows.length > 0;
  }

  /**
   * Idempotent run lookup/creation keyed by an external session id.
   * Safe to call from concurrent processes (unique index on external_id).
   */
  async ensureRun(input: {
    external_id: string;
    agent_name: string;
    goal: string;
    description?: string;
  }): Promise<{ run_id: string; created: boolean }> {
    const find = async () =>
      (
        await this.db.query<{ run_id: string }>(
          `SELECT run_id FROM runs WHERE external_id = $1`,
          [input.external_id],
        )
      )[0];
    const existing = await find();
    if (existing) return { run_id: existing.run_id, created: false };
    try {
      return { ...(await this.startRun(input)), created: true };
    } catch (err) {
      // Lost a race against another process creating the same session run.
      const raced = await find();
      if (raced) return { run_id: raced.run_id, created: false };
      throw err;
    }
  }

  /**
   * Latest run linked to a session. Resumed sessions get extra runs with
   * external ids `<base>#1`, `<base>#2`, ...
   */
  async findLatestRunByExternalBase(
    base: string,
  ): Promise<
    { run_id: string; status: RunStatus; external_id: string } | undefined
  > {
    const rows = await this.db.query<{
      run_id: string;
      status: RunStatus;
      external_id: string;
    }>(
      `SELECT run_id, status, external_id FROM runs
       WHERE external_id = $1 OR external_id LIKE $2
       ORDER BY seq DESC LIMIT 1`,
      [base, `${escapeLike(base)}#%`],
    );
    return rows[0];
  }

  private async requireActiveRun(
    q: Queryable,
    run_id: string,
    lock: boolean,
  ): Promise<void> {
    const rows = await q.query<{ status: RunStatus }>(
      `SELECT status FROM runs WHERE run_id = $1${lock ? " FOR UPDATE" : ""}`,
      [run_id],
    );
    if (rows.length === 0) fail("run_not_found", `no run with id ${run_id}`);
    if (rows[0].status !== "active") {
      fail("run_already_ended", `run ${run_id} is already ${rows[0].status}`);
    }
  }

  // ---------- reads ----------

  async listAgents(): Promise<AgentInfo[]> {
    const rows = await this.db.query<{
      name: string;
      description: string | null;
      created_at: unknown;
      active: number;
      completed: number;
      failed: number;
      last_activity: unknown;
    }>(
      `SELECT a.name, a.description, a.created_at,
        (COUNT(r.run_id) FILTER (WHERE r.status = 'active'))::int AS active,
        (COUNT(r.run_id) FILTER (WHERE r.status = 'completed'))::int AS completed,
        (COUNT(r.run_id) FILTER (WHERE r.status = 'failed'))::int AS failed,
        GREATEST(
          a.created_at, MAX(r.started_at), MAX(r.ended_at),
          (SELECT MAX(e.created_at) FROM entries e
             JOIN runs r2 ON r2.run_id = e.run_id
            WHERE r2.agent_name = a.name)
        ) AS last_activity
       FROM agents a LEFT JOIN runs r ON r.agent_name = a.name
       GROUP BY a.name, a.description, a.created_at
       ORDER BY last_activity DESC`,
    );
    return rows.map((r) => ({
      name: r.name,
      description: r.description,
      created_at: iso(r.created_at),
      runs: {
        active: Number(r.active),
        completed: Number(r.completed),
        failed: Number(r.failed),
      },
      last_activity: iso(r.last_activity),
    }));
  }

  async listRuns(opts: {
    agent_name?: string;
    status?: RunStatus;
    limit?: number;
    cursor?: string;
  }): Promise<Page<RunInfo>> {
    const limit = clampLimit(opts.limit);
    const cursor = parseCursor(opts.cursor);
    const p = new Params();
    const where: string[] = [];
    if (opts.agent_name !== undefined) {
      where.push(`agent_name = ${p.add(opts.agent_name)}`);
    }
    if (opts.status !== undefined) where.push(`status = ${p.add(opts.status)}`);
    if (cursor !== undefined) where.push(`seq < ${p.add(cursor)}`);
    const rows = await this.db.query<RunRow & { seq: number }>(
      `SELECT seq, run_id, agent_name, goal, status, started_at, ended_at
       FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY seq DESC LIMIT ${p.add(limit + 1)}`,
      p.values,
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      items: page.map(mapRun),
      next_cursor: hasMore ? String(Number(page[page.length - 1].seq)) : null,
    };
  }

  async getRun(run_id: string): Promise<RunDetail> {
    const rows = await this.db.query<
      RunRow & { summary: string | null; entry_count: number }
    >(
      `SELECT r.run_id, r.agent_name, r.goal, r.status, r.started_at,
              r.ended_at, r.summary,
              (SELECT COUNT(*) FROM entries e WHERE e.run_id = r.run_id)::int AS entry_count
       FROM runs r WHERE r.run_id = $1`,
      [run_id],
    );
    if (rows.length === 0) fail("run_not_found", `no run with id ${run_id}`);
    return {
      ...mapRun(rows[0]),
      summary: rows[0].summary,
      entry_count: Number(rows[0].entry_count),
    };
  }

  async getEntries(opts: {
    run_id: string;
    kind?: EntryKind;
    since?: string;
    limit?: number;
    cursor?: string;
  }): Promise<Page<EntryInfo>> {
    const limit = clampLimit(opts.limit);
    const cursor = parseCursor(opts.cursor);
    await this.getRun(opts.run_id); // existence check
    const p = new Params();
    const where = [`run_id = ${p.add(opts.run_id)}`];
    if (opts.kind !== undefined) where.push(`kind = ${p.add(opts.kind)}`);
    if (opts.since !== undefined) {
      if (Number.isNaN(Date.parse(opts.since))) {
        fail("invalid_input", "since must be an ISO timestamp");
      }
      where.push(
        `created_at > ${p.add(new Date(opts.since).toISOString())}::timestamptz`,
      );
    }
    if (cursor !== undefined) where.push(`entry_id > ${p.add(cursor)}`);
    const rows = await this.db.query<{
      entry_id: number;
      run_id: string;
      kind: EntryKind;
      content: string;
      refs: string[];
      source: EntrySource;
      created_at: unknown;
    }>(
      `SELECT entry_id, run_id, kind, content, refs, source, created_at
       FROM entries WHERE ${where.join(" AND ")}
       ORDER BY entry_id ASC LIMIT ${p.add(limit + 1)}`,
      p.values,
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        entry_id: Number(r.entry_id),
        run_id: r.run_id,
        kind: r.kind,
        content: r.content,
        refs: r.refs,
        source: r.source,
        created_at: iso(r.created_at),
      })),
      next_cursor: hasMore
        ? String(Number(page[page.length - 1].entry_id))
        : null,
    };
  }

  /** All entries of a run (internal use, e.g. building summaries). */
  async allEntries(run_id: string): Promise<EntryInfo[]> {
    const out: EntryInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.getEntries({
        run_id,
        limit: LIMITS.maxPage,
        cursor,
      });
      out.push(...page.items);
      cursor = page.next_cursor ?? undefined;
    } while (cursor && out.length < 5000);
    return out;
  }

  async search(opts: {
    query: string;
    agent_name?: string;
    kind?: EntryKind;
    limit?: number;
  }): Promise<SearchHit[]> {
    const q = opts.query?.trim();
    if (!q) fail("invalid_input", "query is required");
    const limit = clampLimit(opts.limit);
    const like = `%${escapeLike(q)}%`;

    const ep = new Params();
    const entryWhere = [`e.content ILIKE ${ep.add(like)}`];
    if (opts.agent_name !== undefined) {
      entryWhere.push(`r.agent_name = ${ep.add(opts.agent_name)}`);
    }
    if (opts.kind !== undefined) entryWhere.push(`e.kind = ${ep.add(opts.kind)}`);
    const entries = await this.db.query<{
      entry_id: number;
      run_id: string;
      agent_name: string;
      kind: EntryKind;
      content: string;
      created_at: unknown;
    }>(
      `SELECT e.entry_id, e.run_id, r.agent_name, e.kind, e.content, e.created_at
       FROM entries e JOIN runs r ON r.run_id = e.run_id
       WHERE ${entryWhere.join(" AND ")}
       ORDER BY e.entry_id DESC LIMIT ${ep.add(limit)}`,
      ep.values,
    );

    let summaries: Array<{
      run_id: string;
      agent_name: string;
      summary: string;
      ended_at: unknown;
    }> = [];
    if (opts.kind === undefined) {
      const rp = new Params();
      const runWhere = [`summary ILIKE ${rp.add(like)}`];
      if (opts.agent_name !== undefined) {
        runWhere.push(`agent_name = ${rp.add(opts.agent_name)}`);
      }
      summaries = await this.db.query(
        `SELECT run_id, agent_name, summary, ended_at FROM runs
         WHERE ${runWhere.join(" AND ")} ORDER BY seq DESC LIMIT ${rp.add(limit)}`,
        rp.values,
      );
    }

    const hits: SearchHit[] = [
      ...summaries.map((s) => ({
        type: "run_summary" as const,
        run_id: s.run_id,
        agent_name: s.agent_name,
        text: s.summary,
        created_at: iso(s.ended_at),
      })),
      ...entries.map((e) => ({
        type: "entry" as const,
        run_id: e.run_id,
        agent_name: e.agent_name,
        entry_id: Number(e.entry_id),
        kind: e.kind,
        text: e.content,
        created_at: iso(e.created_at),
      })),
    ];
    hits.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    return hits.slice(0, limit);
  }
}
