import { beforeEach, describe, expect, it } from "vitest";
import { PlenumError, Store } from "../src/store.js";

let store: Store;
beforeEach(() => {
  store = new Store(":memory:");
});

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof PlenumError) return e.code;
    throw e;
  }
}

describe("writes", () => {
  it("creates an agent implicitly on first run and reuses it", () => {
    store.startRun({ agent_name: "backend", goal: "a", description: "API" });
    store.startRun({ agent_name: "backend", goal: "b" });
    const agents = store.listAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0].description).toBe("API"); // not wiped by 2nd run
    expect(agents[0].runs.active).toBe(2);
  });

  it("rejects invalid names", () => {
    for (const bad of ["", "Has Caps", "a/b", "x".repeat(65)]) {
      expect(code(() => store.startRun({ agent_name: bad, goal: "g" }))).toBe(
        "invalid_input",
      );
    }
  });

  it("adds entries and rejects bad kind / oversize content", () => {
    const { run_id } = store.startRun({ agent_name: "a", goal: "g" });
    store.addEntry({ run_id, kind: "note", content: "hi", refs: ["x.ts"] });
    expect(code(() => store.addEntry({ run_id, kind: "nope", content: "x" }))).toBe("invalid_input");
    expect(code(() => store.addEntry({ run_id, kind: "note", content: "x".repeat(10_001) }))).toBe("invalid_input");
    expect(code(() => store.addEntry({ run_id: "missing", kind: "note", content: "x" }))).toBe("run_not_found");
  });

  it("ends runs once; ended runs are immutable", () => {
    const { run_id } = store.startRun({ agent_name: "a", goal: "g" });
    store.endRun({ run_id, status: "completed", summary: "done" });
    expect(code(() => store.addEntry({ run_id, kind: "note", content: "x" }))).toBe("run_already_ended");
    expect(code(() => store.endRun({ run_id, status: "failed", summary: "x" }))).toBe("run_already_ended");
    const run = store.getRun(run_id);
    expect(run.status).toBe("completed");
    expect(run.summary).toBe("done");
    expect(run.ended_at).not.toBeNull();
  });

  it("requires a summary and valid end status", () => {
    const { run_id } = store.startRun({ agent_name: "a", goal: "g" });
    expect(code(() => store.endRun({ run_id, status: "completed", summary: "  " }))).toBe("invalid_input");
    expect(code(() => store.endRun({ run_id, status: "active", summary: "s" }))).toBe("invalid_input");
  });
});

describe("reads", () => {
  it("paginates runs newest first with a cursor", () => {
    for (let i = 0; i < 5; i++) store.startRun({ agent_name: "a", goal: `g${i}` });
    const p1 = store.listRuns({ limit: 2 });
    expect(p1.items.map((r) => r.goal)).toEqual(["g4", "g3"]);
    const p2 = store.listRuns({ limit: 2, cursor: p1.next_cursor! });
    expect(p2.items.map((r) => r.goal)).toEqual(["g2", "g1"]);
    const p3 = store.listRuns({ limit: 2, cursor: p2.next_cursor! });
    expect(p3.items.map((r) => r.goal)).toEqual(["g0"]);
    expect(p3.next_cursor).toBeNull();
  });

  it("filters runs by agent and status", () => {
    const a = store.startRun({ agent_name: "a", goal: "g" }).run_id;
    store.startRun({ agent_name: "b", goal: "g" });
    store.endRun({ run_id: a, status: "failed", summary: "s" });
    expect(store.listRuns({ agent_name: "a" }).items).toHaveLength(1);
    expect(store.listRuns({ status: "active" }).items.map((r) => r.agent_name)).toEqual(["b"]);
  });

  it("paginates entries oldest first and filters by kind", () => {
    const { run_id } = store.startRun({ agent_name: "a", goal: "g" });
    for (let i = 0; i < 4; i++)
      store.addEntry({ run_id, kind: i % 2 ? "decision" : "note", content: `c${i}` });
    const p1 = store.getEntries({ run_id, limit: 3 });
    expect(p1.items.map((e) => e.content)).toEqual(["c0", "c1", "c2"]);
    const p2 = store.getEntries({ run_id, limit: 3, cursor: p1.next_cursor! });
    expect(p2.items.map((e) => e.content)).toEqual(["c3"]);
    expect(store.getEntries({ run_id, kind: "decision" }).items).toHaveLength(2);
    expect(store.getRun(run_id).entry_count).toBe(4);
  });

  it("errors on unknown run for getRun/getEntries", () => {
    expect(code(() => store.getRun("nope"))).toBe("run_not_found");
    expect(code(() => store.getEntries({ run_id: "nope" }))).toBe("run_not_found");
  });

  it("searches entries and summaries across agents, escaping wildcards", () => {
    const a = store.startRun({ agent_name: "a", goal: "g" }).run_id;
    const b = store.startRun({ agent_name: "b", goal: "g" }).run_id;
    store.addEntry({ run_id: a, kind: "decision", content: "Using JWT auth" });
    store.addEntry({ run_id: b, kind: "note", content: "100% done" });
    store.endRun({ run_id: a, status: "completed", summary: "jwt wired up" });

    const jwt = store.search({ query: "jwt" });
    expect(jwt.map((h) => h.type).sort()).toEqual(["entry", "run_summary"]);
    expect(store.search({ query: "jwt", kind: "decision" })).toHaveLength(1);
    expect(store.search({ query: "jwt", agent_name: "b" })).toHaveLength(0);
    expect(store.search({ query: "%" })).toHaveLength(1); // literal %, not wildcard
    expect(code(() => store.search({ query: " " }))).toBe("invalid_input");
  });

  it("reports last activity from entries", () => {
    const { run_id } = store.startRun({ agent_name: "a", goal: "g" });
    store.addEntry({ run_id, kind: "note", content: "x" });
    const [agent] = store.listAgents();
    expect(agent.last_activity >= agent.created_at).toBe(true);
  });
});
