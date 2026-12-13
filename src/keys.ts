import { createHash, randomBytes } from "node:crypto";
import type { Db } from "./db.js";
import { LIMITS, PlenumError, isValidAgentName } from "./store.js";

export interface Identity {
  agent: string;
  keyId: number;
}

export interface KeyInfo {
  id: number;
  agent_name: string;
  label: string | null;
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const hashKey = (key: string): string =>
  createHash("sha256").update(key).digest("hex");

const iso = (v: unknown): string | null =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v.toISOString()
      : String(v);

/**
 * API keys, each bound to one agent name. Only a SHA-256 hash is stored, so a
 * database leak does not reveal usable keys (keys are 256 random bits, which
 * makes an unsalted fast hash appropriate).
 */
export class ApiKeys {
  private cache = new Map<string, { identity: Identity; expires: number }>();

  /** `cacheMs`: how long a verified key is trusted before re-checking the DB. */
  constructor(
    private db: Db,
    private cacheMs = 30_000,
  ) {}

  /** The plaintext key is returned once and cannot be recovered later. */
  async create(
    agent_name: string,
    label?: string,
  ): Promise<{ id: number; key: string }> {
    if (!isValidAgentName(agent_name)) {
      throw new PlenumError(
        "invalid_input",
        `agent name must be 1-${LIMITS.nameMax} chars of lowercase letters, digits, '-' or '_'`,
      );
    }
    const key = `plm_${randomBytes(32).toString("base64url")}`;
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO api_keys (key_hash, key_prefix, agent_name, label)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [hashKey(key), key.slice(0, 8), agent_name, label ?? null],
    );
    return { id: Number(rows[0].id), key };
  }

  async list(): Promise<KeyInfo[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT id, agent_name, label, key_prefix, created_at, last_used_at, revoked_at
       FROM api_keys ORDER BY id`,
    );
    return rows.map((r) => ({
      id: Number(r.id),
      agent_name: String(r.agent_name),
      label: (r.label as string | null) ?? null,
      key_prefix: String(r.key_prefix),
      created_at: iso(r.created_at)!,
      last_used_at: iso(r.last_used_at),
      revoked_at: iso(r.revoked_at),
    }));
  }

  /** Revoked keys stop working once their cache entry expires. */
  async revoke(id: number): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE api_keys SET revoked_at = now()
       WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
      [id],
    );
    this.cache.clear();
    return rows.length > 0;
  }

  async authenticate(key: string): Promise<Identity | undefined> {
    if (!key.startsWith("plm_") || key.length > 200) return undefined;
    const hash = hashKey(key);
    const hit = this.cache.get(hash);
    if (hit && hit.expires > Date.now()) return hit.identity;

    const rows = await this.db.query<{ id: number; agent_name: string }>(
      `SELECT id, agent_name FROM api_keys
       WHERE key_hash = $1 AND revoked_at IS NULL`,
      [hash],
    );
    if (rows.length === 0) {
      this.cache.delete(hash);
      return undefined;
    }
    const identity = { agent: rows[0].agent_name, keyId: Number(rows[0].id) };
    this.cache.set(hash, { identity, expires: Date.now() + this.cacheMs });
    // Best effort; never fail or slow a request over bookkeeping.
    this.db
      .query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1`, [identity.keyId])
      .catch(() => {});
    return identity;
  }
}
