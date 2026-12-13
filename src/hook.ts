import path from "node:path";
import { LIMITS, type EntryKind, type Store } from "./store.js";

/**
 * Claude Code hook handler: turns hook events into Plenum runs and entries.
 * Pure with respect to I/O (store + payload in, optional stdout out) so it is
 * easy to test. See hook-cli.ts for the process wrapper.
 */

export interface HookResult {
  stdout?: string;
}

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;

/** Commands worth recording: tests, builds, installs, git history changes. */
const NOTABLE_CMD =
  /\b(test|tests|vitest|jest|pytest|mocha|build|tsc|lint|eslint|prettier|make|cargo|npm\s+(run|install|ci)|pnpm|yarn|pip3?\s+install|go\s+(build|test)|git\s+(commit|push|merge|rebase|checkout|switch|reset))\b/;

const WRITE_CONTENT_MAX = 3000;
const EDIT_SNIPPET_MAX = 500;
const CMD_MAX = 300;
const OUTPUT_TAIL_MAX = 400;
const ERROR_MAX = 600;
const BRIEFING_RUNS = 6;
const BRIEFING_SUMMARY_MAX = 300;

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}… [+${s.length - max} chars]`;
}

function tail(s: string, max: number): string {
  return s.length <= max ? s : `…${s.slice(s.length - max)}`;
}

export function deriveAgentName(env: Env, cwd: string | undefined): string {
  const raw = env.PLENUM_AGENT_NAME || path.basename(cwd ?? "") || "";
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, LIMITS.nameMax);
  return clean || "claude-code";
}

function rel(file: string, cwd: string | undefined): string {
  if (!cwd) return file;
  const r = path.relative(cwd, file);
  return r && !r.startsWith("..") && !path.isAbsolute(r) ? r : file;
}

function sessionBase(sessionId: string): string {
  return `claude-code:${sessionId}`;
}

export async function handleHook(
  store: Store,
  payload: unknown,
  env: Env = process.env,
): Promise<HookResult> {
  if (!isObj(payload)) return {};
  const sessionId = str(payload.session_id);
  const event = str(payload.hook_event_name);
  if (!sessionId || !event) return {};
  const cwd = str(payload.cwd);
  const base = sessionBase(sessionId);
  const agent = deriveAgentName(env, cwd);

  switch (event) {
    case "SessionStart":
      return await onSessionStart(store, base, agent, cwd);
    case "PostToolUse":
    case "PostToolUseFailure":
      await onTool(store, base, agent, cwd, event, payload);
      return {};
    case "SessionEnd":
      await onSessionEnd(store, base, str(payload.reason));
      return {};
    default:
      return {};
  }
}

// ---------- run resolution ----------

async function newRunForSession(
  store: Store,
  base: string,
  agent: string,
  cwd: string | undefined,
  previousExternalId?: string,
): Promise<string> {
  let external_id = base;
  if (previousExternalId) {
    const k =
      previousExternalId === base
        ? 0
        : Number(previousExternalId.slice(base.length + 1));
    external_id = `${base}#${(Number.isInteger(k) ? k : 0) + 1}`;
  }
  return (await store.ensureRun({
    external_id,
    agent_name: agent,
    goal: truncate(`Claude Code session in ${cwd ?? "unknown directory"}`, LIMITS.goalMax),
  })).run_id;
}

/** The session's active run, creating one if hooks were installed mid-session. */
async function activeRunId(
  store: Store,
  base: string,
  agent: string,
  cwd: string | undefined,
): Promise<string | undefined> {
  const latest = await store.findLatestRunByExternalBase(base);
  if (!latest) return newRunForSession(store, base, agent, cwd);
  return latest.status === "active" ? latest.run_id : undefined;
}

// ---------- SessionStart ----------

async function onSessionStart(
  store: Store,
  base: string,
  agent: string,
  cwd: string | undefined,
): Promise<HookResult> {
  const latest = await store.findLatestRunByExternalBase(base);
  const run_id =
    latest && latest.status === "active"
      ? latest.run_id
      : await newRunForSession(store, base, agent, cwd, latest?.external_id);

  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: await buildBriefing(store, agent, run_id),
      },
    }),
  };
}

export async function buildBriefing(
  store: Store,
  agent: string,
  ownRunId: string,
): Promise<string> {
  const others = (await store.listRuns({ limit: 30 })).items
    .filter((r) => r.run_id !== ownRunId)
    .slice(0, BRIEFING_RUNS);

  const lines: string[] = [
    "# Plenum shared memory",
    `You are agent "${agent}". Your Plenum run_id for this session is ${ownRunId}.`,
    "Plenum automatically records your file changes and notable commands, and closes your run when the session ends.",
    "Use the plenum MCP tools to read other agents' work (list_runs, get_run, get_entries, search) " +
      "and add_entry with your run_id to record decisions others should know about. You do not need to call start_run.",
    "",
  ];

  if (others.length === 0) {
    lines.push("No other agent work has been recorded yet.");
  } else {
    lines.push("Recent work by other agents (newest first):");
    for (const r of others) {
      const detail = await store.getRun(r.run_id);
      const state =
        r.status === "active" ? "active (may be abandoned)" : r.status;
      const summary = detail.summary
        ? ` — ${truncate(detail.summary.replace(/\s+/g, " "), BRIEFING_SUMMARY_MAX)}`
        : ` — ${detail.entry_count} entries so far`;
      lines.push(
        `- ${r.agent_name} [${state}] ${truncate(r.goal, 120)}${summary} (run_id: ${r.run_id})`,
      );
    }
  }
  return lines.join("\n");
}

// ---------- tool events ----------

async function record(
  store: Store,
  run_id: string,
  kind: EntryKind,
  content: string,
  refs?: string[],
): Promise<void> {
  try {
    await store.addEntry({ run_id, kind, content, refs, source: "hook" });
  } catch (err) {
    // The agent may have ended the run itself; late events are dropped.
    if ((err as { code?: string }).code === "run_already_ended") return;
    throw err;
  }
}

async function onTool(
  store: Store,
  base: string,
  agent: string,
  cwd: string | undefined,
  event: string,
  payload: Json,
): Promise<void> {
  const tool = str(payload.tool_name);
  const input = isObj(payload.tool_input) ? payload.tool_input : {};
  if (!tool) return;

  // Decide what to record before touching the store.
  let entry:
    | { kind: EntryKind; content: string; refs?: string[] }
    | undefined;

  if (event === "PostToolUse" && (tool === "Write" || tool === "Edit" || tool === "MultiEdit")) {
    const file = str(input.file_path);
    if (!file) return;
    const name = rel(file, cwd);
    if (tool === "Write") {
      const content = str(input.content) ?? "";
      const resp = isObj(payload.tool_response) ? payload.tool_response : {};
      const verb = resp.type === "update" ? "Overwrote" : "Created";
      entry = {
        kind: "file_change",
        content: `${verb} ${name} (${content.length} chars)\n\n${truncate(content, WRITE_CONTENT_MAX)}`,
        refs: [file],
      };
    } else if (tool === "Edit") {
      entry = {
        kind: "file_change",
        content:
          `Edited ${name}\n- ${truncate(str(input.old_string) ?? "", EDIT_SNIPPET_MAX)}\n` +
          `+ ${truncate(str(input.new_string) ?? "", EDIT_SNIPPET_MAX)}`,
        refs: [file],
      };
    } else {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      entry = {
        kind: "file_change",
        content: `Edited ${name} (${edits.length} edits)`,
        refs: [file],
      };
    }
  } else if (tool === "Bash") {
    const cmd = str(input.command);
    if (!cmd || !NOTABLE_CMD.test(cmd)) return;
    if (event === "PostToolUse") {
      const resp = isObj(payload.tool_response) ? payload.tool_response : {};
      const out = (str(resp.stdout) ?? "").trim();
      entry = {
        kind: "progress",
        content:
          `Ran: ${truncate(cmd, CMD_MAX)}` +
          (out ? `\n${tail(out, OUTPUT_TAIL_MAX)}` : ""),
      };
    } else {
      entry = {
        kind: "blocker",
        content:
          `Command failed: ${truncate(cmd, CMD_MAX)}\n` +
          truncate(str(payload.error) ?? "", ERROR_MAX),
      };
    }
  }

  if (!entry) return;
  const run_id = await activeRunId(store, base, agent, cwd);
  if (!run_id) return;
  await record(store, run_id, entry.kind, entry.content, entry.refs);
}

// ---------- SessionEnd ----------

async function onSessionEnd(
  store: Store,
  base: string,
  reason: string | undefined,
): Promise<void> {
  const latest = await store.findLatestRunByExternalBase(base);
  if (!latest || latest.status !== "active") return;

  const entries = await store.allEntries(latest.run_id);
  const hookEntries = entries.filter((e) => e.source === "hook");
  const files = [
    ...new Set(
      hookEntries
        .filter((e) => e.kind === "file_change")
        .flatMap((e) => e.refs),
    ),
  ];
  const failures = hookEntries.filter((e) => e.kind === "blocker").length;
  const notes = entries.filter((e) => e.source === "agent").length;

  const parts = [`Session ended (${reason ?? "unknown"}).`];
  parts.push(
    files.length
      ? `Changed ${files.length} file(s): ${files.slice(0, 8).join(", ")}${files.length > 8 ? `, +${files.length - 8} more` : ""}.`
      : "No file changes captured.",
  );
  if (failures) parts.push(`${failures} command failure(s) recorded.`);
  if (notes) parts.push(`${notes} agent-written entr${notes === 1 ? "y" : "ies"}.`);

  await store.endRunIfActive({
    run_id: latest.run_id,
    status: "completed",
    summary: truncate(parts.join(" "), LIMITS.summaryMax),
  });
}
