import { beforeEach, describe, expect, it } from "vitest";
import { deriveAgentName, handleHook } from "../src/hook.js";
import { Store } from "../src/store.js";

let store: Store;
beforeEach(() => {
  store = new Store(":memory:");
});

const SID = "d41d3c8c-45a9-4508-828c-ea15364d847f";
const CWD = "/work/frontend";
const env = { PLENUM_AGENT_NAME: "frontend-agent" };
const ev = (name: string, extra: object = {}, sid = SID) => ({
  session_id: sid,
  cwd: CWD,
  hook_event_name: name,
  ...extra,
});
const hook = (name: string, extra: object = {}, sid = SID) =>
  handleHook(store, ev(name, extra, sid), env);

function runsOf(agent: string) {
  return store.listRuns({ agent_name: agent }).items;
}
function entriesOf(agent: string) {
  const [r] = runsOf(agent);
  return store.allEntries(r.run_id);
}

describe("agent name", () => {
  it("prefers env, else cwd basename, sanitized", () => {
    expect(deriveAgentName({ PLENUM_AGENT_NAME: "My Agent!" }, "/x")).toBe("my-agent");
    expect(deriveAgentName({}, "/Users/me/My Project")).toBe("my-project");
    expect(deriveAgentName({}, "/")).toBe("claude-code");
    expect(deriveAgentName({}, undefined)).toBe("claude-code");
  });
});

describe("SessionStart", () => {
  it("creates one run per session, idempotently", () => {
    hook("SessionStart", { source: "startup" });
    hook("SessionStart", { source: "startup" });
    expect(runsOf("frontend-agent")).toHaveLength(1);
  });

  it("injects a briefing as additionalContext with own run_id", () => {
    const out = hook("SessionStart", { source: "startup" });
    const parsed = JSON.parse(out.stdout!);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    const ctx: string = parsed.hookSpecificOutput.additionalContext;
    expect(ctx).toContain(runsOf("frontend-agent")[0].run_id);
    expect(ctx).toContain("No other agent work");
  });

  it("briefing lists other agents' runs with summaries, not its own", () => {
    const other = store.startRun({ agent_name: "backend-agent", goal: "orders api" });
    store.endRun({ run_id: other.run_id, status: "completed", summary: "JWT + /v2/orders done" });
    const ctx = JSON.parse(hook("SessionStart").stdout!).hookSpecificOutput.additionalContext;
    expect(ctx).toContain("backend-agent [completed]");
    expect(ctx).toContain("JWT + /v2/orders done");
    expect(ctx).not.toContain("frontend-agent [");
  });

  it("flags active runs as possibly abandoned", () => {
    store.startRun({ agent_name: "backend-agent", goal: "g" });
    const ctx = JSON.parse(hook("SessionStart").stdout!).hookSpecificOutput.additionalContext;
    expect(ctx).toContain("may be abandoned");
  });

  it("opens a fresh run when a session resumes after ending", () => {
    hook("SessionStart");
    hook("SessionEnd", { reason: "resume" });
    hook("SessionStart", { source: "resume" });
    const runs = runsOf("frontend-agent");
    expect(runs).toHaveLength(2);
    expect(runs.map((r) => r.status).sort()).toEqual(["active", "completed"]);
    hook("SessionEnd", { reason: "other" });
    hook("SessionStart", { source: "resume" });
    expect(runsOf("frontend-agent")).toHaveLength(3);
  });
});

describe("PostToolUse", () => {
  beforeEach(() => {
    hook("SessionStart");
  });

  it("records Write with content and relative path, tagged as hook", () => {
    hook("PostToolUse", {
      tool_name: "Write",
      tool_input: { file_path: "/work/frontend/src/a.ts", content: "export const a = 1;" },
      tool_response: { type: "create", filePath: "/work/frontend/src/a.ts" },
    });
    const [e] = entriesOf("frontend-agent");
    expect(e.kind).toBe("file_change");
    expect(e.source).toBe("hook");
    expect(e.content).toContain("Created src/a.ts");
    expect(e.content).toContain("export const a = 1;");
    expect(e.refs).toEqual(["/work/frontend/src/a.ts"]);
  });

  it("truncates large Write content", () => {
    hook("PostToolUse", {
      tool_name: "Write",
      tool_input: { file_path: "/work/frontend/big.txt", content: "x".repeat(50_000) },
      tool_response: { type: "update" },
    });
    const [e] = entriesOf("frontend-agent");
    expect(e.content.length).toBeLessThan(3200);
    expect(e.content).toContain("Overwrote big.txt");
    expect(e.content).toContain("[+47000 chars]");
  });

  it("records Edit as old/new snippets", () => {
    hook("PostToolUse", {
      tool_name: "Edit",
      tool_input: { file_path: "/work/frontend/a.ts", old_string: "world", new_string: "plenum" },
      tool_response: {},
    });
    const [e] = entriesOf("frontend-agent");
    expect(e.content).toContain("Edited a.ts");
    expect(e.content).toContain("- world");
    expect(e.content).toContain("+ plenum");
  });

  it("records notable Bash commands with output tail, skips the rest", () => {
    hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_response: { stdout: "Tests 11 passed", stderr: "" },
    });
    hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: "ls -la" },
      tool_response: { stdout: "x" },
    });
    const es = entriesOf("frontend-agent");
    expect(es).toHaveLength(1);
    expect(es[0].kind).toBe("progress");
    expect(es[0].content).toContain("Ran: npm test");
    expect(es[0].content).toContain("Tests 11 passed");
  });

  it("records failed notable commands as blockers, skips failed trivial ones", () => {
    hook("PostToolUseFailure", {
      tool_name: "Bash",
      tool_input: { command: "npm run build" },
      error: "Exit code 2\nerror TS2304",
    });
    hook("PostToolUseFailure", {
      tool_name: "Bash",
      tool_input: { command: "ls /nonexistent-dir" },
      error: "Exit code 1\nls: no such file",
    });
    const es = entriesOf("frontend-agent");
    expect(es).toHaveLength(1);
    expect(es[0].kind).toBe("blocker");
    expect(es[0].content).toContain("Exit code 2");
  });

  it("creates the run if hooks were installed mid-session", () => {
    hook("PostToolUse", {
      tool_name: "Write",
      tool_input: { file_path: "/work/frontend/z.ts", content: "z" },
      tool_response: {},
    }, "other-session");
    expect(runsOf("frontend-agent")).toHaveLength(2);
  });

  it("drops events after the agent ended its own run", () => {
    const [r] = runsOf("frontend-agent");
    store.endRun({ run_id: r.run_id, status: "completed", summary: "mine" });
    hook("PostToolUse", {
      tool_name: "Write",
      tool_input: { file_path: "/work/frontend/late.ts", content: "x" },
      tool_response: {},
    });
    expect(store.allEntries(r.run_id)).toHaveLength(0);
    expect(runsOf("frontend-agent")).toHaveLength(1);
  });

  it("ignores unrelated tools and malformed payloads without throwing", () => {
    hook("PostToolUse", { tool_name: "Read", tool_input: { file_path: "/x" } });
    hook("PostToolUse", { tool_name: "Write", tool_input: {} });
    expect(handleHook(store, null, env)).toEqual({});
    expect(handleHook(store, { hook_event_name: "SessionStart" }, env)).toEqual({});
    expect(handleHook(store, "garbage", env)).toEqual({});
    expect(entriesOf("frontend-agent")).toHaveLength(0);
  });
});

describe("SessionEnd", () => {
  it("closes the run with a generated summary", () => {
    hook("SessionStart");
    for (const f of ["a.ts", "b.ts"]) {
      hook("PostToolUse", {
        tool_name: "Write",
        tool_input: { file_path: `/work/frontend/${f}`, content: "x" },
        tool_response: {},
      });
    }
    hook("PostToolUseFailure", {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      error: "Exit code 1",
    });
    hook("SessionEnd", { reason: "other" });
    const [r] = runsOf("frontend-agent");
    const run = store.getRun(r.run_id);
    expect(run.status).toBe("completed");
    expect(run.summary).toContain("Changed 2 file(s)");
    expect(run.summary).toContain("1 command failure(s)");
  });

  it("does not overwrite a summary the agent wrote itself", () => {
    hook("SessionStart");
    const [r] = runsOf("frontend-agent");
    store.endRun({ run_id: r.run_id, status: "completed", summary: "my own summary" });
    hook("SessionEnd", { reason: "other" });
    expect(store.getRun(r.run_id).summary).toBe("my own summary");
  });

  it("is a no-op for unknown sessions", () => {
    hook("SessionEnd", { reason: "other" }, "never-seen");
    expect(store.listAgents()).toHaveLength(0);
  });
});
