import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../src/http.js";
import { ApiKeys } from "../src/keys.js";
import type { Db } from "../src/db.js";
import type { Store } from "../src/store.js";
import { freshApp } from "./helpers.js";

let db: Db;
let store: Store;
let keys: ApiKeys;
let server: Server;
let base: string;
const clients: Client[] = [];

beforeEach(async () => {
  ({ db, store } = await freshApp());
  keys = new ApiKeys(db, 0); // no caching, so revocation is immediate
  server = createHttpServer({ store, keys, maxBodyBytes: 20_000 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})));
  await new Promise<void>((r) => server.close(() => r()));
});

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
  );
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: object = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as Array<{ text: string }>)[0].text;
  return { isError: !!r.isError, text, json: r.isError ? undefined : JSON.parse(text) };
}

const post = (path: string, key: string | undefined, body: unknown) =>
  fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("keys", () => {
  it("stores only a hash and never returns the key again", async () => {
    const { key } = await keys.create("backend-agent", "ci");
    const rows = await db.query<{ key_hash: string }>("SELECT key_hash FROM api_keys");
    expect(rows[0].key_hash).not.toContain(key);
    expect(key.startsWith("plm_")).toBe(true);
    const listed = await keys.list();
    expect(listed[0]).toMatchObject({ agent_name: "backend-agent", label: "ci" });
    expect(JSON.stringify(listed)).not.toContain(key);
  });

  it("rejects invalid agent names", async () => {
    await expect(keys.create("Bad Name")).rejects.toThrow(/agent name/);
  });

  it("revoked keys stop authenticating", async () => {
    const { id, key } = await keys.create("a");
    expect((await keys.authenticate(key))?.agent).toBe("a");
    expect(await keys.revoke(id)).toBe(true);
    expect(await keys.authenticate(key)).toBeUndefined();
    expect(await keys.revoke(id)).toBe(false);
  });
});

describe("http basics", () => {
  it("healthz is open", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("rejects missing, malformed and unknown keys with 401", async () => {
    for (const key of [undefined, "nope", "plm_unknown"]) {
      const res = await post("/mcp", key, {});
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect((await post("/ingest/claude-code", undefined, {})).status).toBe(401);
  });

  it("404s unknown paths and 405s wrong methods", async () => {
    const { key } = await keys.create("a");
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${key}` } });
    expect(get.status).toBe(405);
  });

  it("400s invalid JSON and 413s oversized bodies", async () => {
    const { key } = await keys.create("a");
    expect((await post("/ingest/claude-code", key, "{not json")).status).toBe(400);
    const big = await post("/ingest/claude-code", key, { pad: "x".repeat(30_000) });
    expect(big.status).toBe(413);
  });
});

describe("MCP over HTTP", () => {
  it("lists tools and works end to end using the key's identity", async () => {
    const { key } = await keys.create("backend-agent");
    const c = await connect(key);
    expect((await c.listTools()).tools.map((t) => t.name)).toContain("start_run");

    const { run_id } = (await call(c, "start_run", { goal: "orders api" })).json;
    await call(c, "add_entry", { run_id, kind: "decision", content: "Using JWT" });
    await call(c, "end_run", { run_id, status: "completed", summary: "done" });

    const agents = (await call(c, "list_agents")).json;
    expect(agents.map((a: { name: string }) => a.name)).toEqual(["backend-agent"]);
    const entries = (await call(c, "get_entries", { run_id })).json;
    expect(entries.items[0].content).toBe("Using JWT");
  });

  it("lets every agent read everything but write only as itself", async () => {
    const a = await connect((await keys.create("agent-a")).key);
    const b = await connect((await keys.create("agent-b")).key);

    const { run_id } = (await call(a, "start_run", { goal: "mine" })).json;
    await call(a, "add_entry", { run_id, kind: "note", content: "secret sauce" });

    // b can read a's work
    expect((await call(b, "search", { query: "secret sauce" })).json).toHaveLength(1);
    expect((await call(b, "get_run", { run_id })).json.agent_name).toBe("agent-a");

    // but cannot write to a's run, end it, or impersonate a
    const add = await call(b, "add_entry", { run_id, kind: "note", content: "hijack" });
    expect(add.isError).toBe(true);
    expect(add.text).toContain("forbidden");
    expect((await call(b, "end_run", { run_id, status: "failed", summary: "x" })).text).toContain("forbidden");
    expect((await call(b, "start_run", { agent_name: "agent-a", goal: "g" })).text).toContain("forbidden");

    // naming yourself explicitly is fine
    expect((await call(b, "start_run", { agent_name: "agent-b", goal: "g" })).isError).toBe(false);
    expect((await call(a, "get_entries", { run_id })).json.items).toHaveLength(1);
  });

  it("stops working when the key is revoked", async () => {
    const { id, key } = await keys.create("a");
    await keys.revoke(id);
    await expect(connect(key)).rejects.toThrow();
  });
});

describe("ingest endpoint", () => {
  const SID = "11111111-2222-3333-4444-555555555555";
  const ev = (name: string, extra: object = {}) => ({
    session_id: SID,
    cwd: "/some/project",
    hook_event_name: name,
    ...extra,
  });

  it("captures a session; agent name comes from the key, not the payload", async () => {
    const { key } = await keys.create("frontend-agent");

    const start = await post("/ingest/claude-code", key, ev("SessionStart", { source: "startup" }));
    expect(start.status).toBe(200);
    const { stdout } = (await start.json()) as { stdout: string };
    const ctx = JSON.parse(stdout).hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('You are agent "frontend-agent"');

    await post("/ingest/claude-code", key, ev("PostToolUse", {
      tool_name: "Write",
      tool_input: { file_path: "/some/project/a.ts", content: "export const a = 1;" },
      tool_response: { type: "create" },
    }));
    const end = await post("/ingest/claude-code", key, ev("SessionEnd", { reason: "other" }));
    expect(((await end.json()) as { stdout: null }).stdout).toBeNull();

    const [run] = (await store.listRuns({ agent_name: "frontend-agent" })).items;
    expect(run.status).toBe("completed");
    const entries = await store.allEntries(run.run_id);
    expect(entries[0]).toMatchObject({ kind: "file_change", source: "hook" });
    expect(entries[0].content).toContain("export const a = 1;");
    // not named after the cwd ("project")
    expect((await store.listAgents()).map((a) => a.name)).toEqual(["frontend-agent"]);
  });

  it("another agent's briefing shows what the first one did", async () => {
    const { key: ka } = await keys.create("backend-agent");
    const { key: kb } = await keys.create("frontend-agent");
    await post("/ingest/claude-code", ka, { ...ev("SessionStart"), session_id: "s-a" });
    await post("/ingest/claude-code", ka, { ...ev("SessionEnd", { reason: "other" }), session_id: "s-a" });

    const res = await post("/ingest/claude-code", kb, { ...ev("SessionStart"), session_id: "s-b" });
    const ctx = JSON.parse(((await res.json()) as { stdout: string }).stdout).hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain("backend-agent [completed]");
  });
});
