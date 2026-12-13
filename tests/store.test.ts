import { beforeEach, describe, expect, it } from "vitest";
import { PlenumError, Store } from "../src/store.js";
import { freshStore } from "./helpers.js";

let store: Store;
beforeEach(async () => {
  store = await freshStore();
});

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof PlenumError) return e.code;
    throw e;
  }
}

describe("writes", () => {
  it("creates an agent implicitly on first run and reuses it", async () => {
    await store.startRun({ agent_name: "backend", goal: "a", description: "API" });
    await store.startRun({ agent_name: "backend", goal: "b" });
    const agents = await store.listAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0].description).toBe("API"); // not wiped by 2nd run
    expect(agents[0].runs.active).toBe(2);
  });

  it("rejects invalid names", async () => {
    for (const bad of ["", "Has Caps", "a/b", "x".repeat(65)]) {
      expect(await code(() => store.startRun({ agent_name: bad, goal: "g" }))).toBe(
        "invalid_input",
      );
    }
  });

  it("adds entries and rejects bad kind / oversize content", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    await store.addEntry({ run_id, kind: "note", content: "hi", refs: ["x.ts"] });
    expect(await code(() => store.addEntry({ run_id, kind: "nope", content: "x" }))).toBe("invalid_input");
    expect(await code(() => store.addEntry({ run_id, kind: "note", content: "x".repeat(10_001) }))).toBe("invalid_input");
    expect(await code(() => store.addEntry({ run_id: "missing", kind: "note", content: "x" }))).toBe("run_not_found");
  });

  it("ends runs once; ended runs are immutable", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    await store.endRun({ run_id, status: "completed", summary: "done" });
    expect(await code(() => store.addEntry({ run_id, kind: "note", content: "x" }))).toBe("run_already_ended");
    expect(await code(() => store.endRun({ run_id, status: "failed", summary: "x" }))).toBe("run_already_ended");
    const run = await store.getRun(run_id);
    expect(run.status).toBe("completed");
    expect(run.summary).toBe("done");
    expect(run.ended_at).not.toBeNull();
  });

  it("requires a summary and valid end status", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    expect(await code(() => store.endRun({ run_id, status: "completed", summary: "  " }))).toBe("invalid_input");
    expect(await code(() => store.endRun({ run_id, status: "active", summary: "s" }))).toBe("invalid_input");
  });

  it("endRunIfActive ends once and reports whether it did", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    expect(await store.endRunIfActive({ run_id, status: "completed", summary: "s" })).toBe(true);
    expect(await store.endRunIfActive({ run_id, status: "failed", summary: "t" })).toBe(false);
    expect(await store.endRunIfActive({ run_id: "nope", status: "failed", summary: "t" })).toBe(false);
    expect((await store.getRun(run_id)).summary).toBe("s");
  });
});

describe("reads", () => {
  it("paginates runs newest first with a cursor", async () => {
    for (let i = 0; i < 5; i++) await store.startRun({ agent_name: "a", goal: `g${i}` });
    const p1 = await store.listRuns({ limit: 2 });
    expect(p1.items.map((r) => r.goal)).toEqual(["g4", "g3"]);
    const p2 = await store.listRuns({ limit: 2, cursor: p1.next_cursor! });
    expect(p2.items.map((r) => r.goal)).toEqual(["g2", "g1"]);
    const p3 = await store.listRuns({ limit: 2, cursor: p2.next_cursor! });
    expect(p3.items.map((r) => r.goal)).toEqual(["g0"]);
    expect(p3.next_cursor).toBeNull();
  });

  it("filters runs by agent and status", async () => {
    const a = (await store.startRun({ agent_name: "a", goal: "g" })).run_id;
    await store.startRun({ agent_name: "b", goal: "g" });
    await store.endRun({ run_id: a, status: "failed", summary: "s" });
    expect((await store.listRuns({ agent_name: "a" })).items).toHaveLength(1);
    expect((await store.listRuns({ status: "active" })).items.map((r) => r.agent_name)).toEqual(["b"]);
  });

  it("returns timestamps as ISO strings", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    const run = await store.getRun(run_id);
    expect(run.started_at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(run.ended_at).toBeNull();
  });

  it("paginates entries oldest first and filters by kind", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    for (let i = 0; i < 4; i++)
      await store.addEntry({ run_id, kind: i % 2 ? "decision" : "note", content: `c${i}`, refs: [`r${i}`] });
    const p1 = await store.getEntries({ run_id, limit: 3 });
    expect(p1.items.map((e) => e.content)).toEqual(["c0", "c1", "c2"]);
    expect(p1.items[0].refs).toEqual(["r0"]);
    const p2 = await store.getEntries({ run_id, limit: 3, cursor: p1.next_cursor! });
    expect(p2.items.map((e) => e.content)).toEqual(["c3"]);
    expect((await store.getEntries({ run_id, kind: "decision" })).items).toHaveLength(2);
    expect((await store.getRun(run_id)).entry_count).toBe(4);
  });

  it("filters entries by time", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    await store.addEntry({ run_id, kind: "note", content: "old" });
    const mid = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    await store.addEntry({ run_id, kind: "note", content: "new" });
    const got = await store.getEntries({ run_id, since: mid });
    expect(got.items.map((e) => e.content)).toEqual(["new"]);
    expect(await code(() => store.getEntries({ run_id, since: "garbage" }))).toBe("invalid_input");
  });

  it("errors on unknown run for getRun/getEntries", async () => {
    expect(await code(() => store.getRun("nope"))).toBe("run_not_found");
    expect(await code(() => store.getEntries({ run_id: "nope" }))).toBe("run_not_found");
  });

  it("searches entries and summaries across agents, escaping wildcards", async () => {
    const a = (await store.startRun({ agent_name: "a", goal: "g" })).run_id;
    const b = (await store.startRun({ agent_name: "b", goal: "g" })).run_id;
    await store.addEntry({ run_id: a, kind: "decision", content: "Using JWT auth" });
    await store.addEntry({ run_id: b, kind: "note", content: "100% done" });
    await store.endRun({ run_id: a, status: "completed", summary: "jwt wired up" });

    const jwt = await store.search({ query: "jwt" });
    expect(jwt.map((h) => h.type).sort()).toEqual(["entry", "run_summary"]);
    expect(await store.search({ query: "jwt", kind: "decision" })).toHaveLength(1);
    expect(await store.search({ query: "jwt", agent_name: "b" })).toHaveLength(0);
    expect(await store.search({ query: "%" })).toHaveLength(1); // literal %, not wildcard
    expect(await store.search({ query: "_" })).toHaveLength(0); // literal _, not wildcard
    expect(await code(() => store.search({ query: " " }))).toBe("invalid_input");
  });

  it("reports last activity from entries", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    await store.addEntry({ run_id, kind: "note", content: "x" });
    const [agent] = await store.listAgents();
    expect(agent.last_activity >= agent.created_at).toBe(true);
  });
});

describe("sessions and concurrency", () => {
  it("ensureRun is idempotent per external id", async () => {
    const a = await store.ensureRun({ external_id: "s1", agent_name: "x", goal: "g" });
    const b = await store.ensureRun({ external_id: "s1", agent_name: "x", goal: "g" });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.run_id).toBe(a.run_id);
  });

  it("finds the latest run for a session base, including resumed ones", async () => {
    await store.ensureRun({ external_id: "s1", agent_name: "x", goal: "g" });
    const second = await store.ensureRun({ external_id: "s1#1", agent_name: "x", goal: "g" });
    await store.ensureRun({ external_id: "s10", agent_name: "x", goal: "g" }); // different session
    const latest = await store.findLatestRunByExternalBase("s1");
    expect(latest?.run_id).toBe(second.run_id);
    expect(await store.findLatestRunByExternalBase("nope")).toBeUndefined();
  });

  it("serializes parallel entry writes without losing any", async () => {
    const { run_id } = await store.startRun({ agent_name: "a", goal: "g" });
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.addEntry({ run_id, kind: "note", content: `n${i}` }),
      ),
    );
    expect((await store.getRun(run_id)).entry_count).toBe(10);
  });
});
