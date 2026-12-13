import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Identity } from "./keys.js";
import { ENTRY_KINDS, LIMITS, PlenumError, type Store } from "./store.js";

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof PlenumError) {
      return {
        isError: true,
        content: [{ type: "text", text: `${err.code}: ${err.message}` }],
      };
    }
    throw err;
  }
}

const kindSchema = z.enum(ENTRY_KINDS);
const limitSchema = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe(`Page size (default ${LIMITS.defaultPage}, max ${LIMITS.maxPage})`);
const cursorSchema = z
  .string()
  .optional()
  .describe("Opaque cursor from a previous response's next_cursor");

/**
 * `identity` is set when the caller authenticated with an API key (HTTP).
 * Such callers read everything but can only write as their own agent.
 * Without it (local stdio) agents name themselves and no ownership is checked.
 */
export function createServer(store: Store, identity?: Identity): McpServer {
  const assertOwns = async (run_id: string): Promise<void> => {
    if (!identity) return;
    const run = await store.getRun(run_id);
    if (run.agent_name !== identity.agent) {
      throw new PlenumError(
        "forbidden",
        `run ${run_id} belongs to ${run.agent_name}; your key is for ${identity.agent}`,
      );
    }
  };

  const server = new McpServer(
    { name: "plenum", version: "0.1.0" },
    {
      instructions:
        "Plenum stores what agents did so you can see other agents' work. " +
        "To catch up: list_agents -> list_runs -> get_run (summary) -> get_entries/search for detail. " +
        "To record your own work: start_run with a name you choose for yourself, add_entry as you go, end_run with a summary.",
    },
  );

  // ---------- writes ----------

  server.registerTool(
    "start_run",
    {
      description:
        "Start a working session. Reuse the same agent name every time so your history accumulates. " +
        "Returns a run_id for later calls. If your connection is tied to an agent by its API key, agent_name is optional.",
      inputSchema: {
        agent_name: z
          .string()
          .optional()
          .describe("Your self-chosen name, e.g. backend-agent (lowercase letters, digits, - and _)"),
        goal: z.string().describe("Short statement of what this run is trying to do"),
        description: z
          .string()
          .optional()
          .describe("What this agent is for; updates the agent's description"),
      },
    },
    (args) =>
      run(async () => {
        if (identity && args.agent_name && args.agent_name !== identity.agent) {
          throw new PlenumError(
            "forbidden",
            `your key is for agent ${identity.agent}, not ${args.agent_name}`,
          );
        }
        const agent_name = identity?.agent ?? args.agent_name;
        if (!agent_name) {
          throw new PlenumError("invalid_input", "agent_name is required");
        }
        return store.startRun({ ...args, agent_name });
      }),
  );

  server.registerTool(
    "add_entry",
    {
      description:
        "Append an item to an active run: progress, decision, file_change, blocker, output, or note. Entries cannot be edited later.",
      inputSchema: {
        run_id: z.string(),
        kind: kindSchema,
        content: z.string().describe(`Max ${LIMITS.contentMax} chars`),
        refs: z
          .array(z.string())
          .optional()
          .describe("Optional references such as file paths or entry ids"),
      },
    },
    (args) =>
      run(async () => {
        await assertOwns(args.run_id);
        return store.addEntry(args);
      }),
  );

  server.registerTool(
    "end_run",
    {
      description:
        "End an active run as completed or failed with a short summary other agents will read first. Final: the run cannot be changed afterwards.",
      inputSchema: {
        run_id: z.string(),
        status: z.enum(["completed", "failed"]),
        summary: z.string().describe(`Max ${LIMITS.summaryMax} chars`),
      },
    },
    (args) =>
      run(async () => {
        await assertOwns(args.run_id);
        return store.endRun(args);
      }),
  );

  // ---------- reads ----------

  const readOnly = { readOnlyHint: true } as const;

  server.registerTool(
    "list_agents",
    {
      description:
        "List every agent with its description, run counts by status, and last activity. Start here to see who has worked on this.",
      inputSchema: {},
      annotations: readOnly,
    },
    () => run(() => store.listAgents()),
  );

  server.registerTool(
    "list_runs",
    {
      description:
        "Index of runs, newest first (no summaries or entries). Filter by agent or status. Note: 'active' runs may be abandoned.",
      inputSchema: {
        agent_name: z.string().optional(),
        status: z.enum(["active", "completed", "failed"]).optional(),
        limit: limitSchema,
        cursor: cursorSchema,
      },
      annotations: readOnly,
    },
    (args) => run(() => store.listRuns(args)),
  );

  server.registerTool(
    "get_run",
    {
      description:
        "Get one run including its summary and entry count (not the entries themselves).",
      inputSchema: { run_id: z.string() },
      annotations: readOnly,
    },
    ({ run_id }) => run(() => store.getRun(run_id)),
  );

  server.registerTool(
    "get_entries",
    {
      description:
        "Entries of one run, oldest first, paginated. Optionally filter by kind or by time (since, ISO timestamp).",
      inputSchema: {
        run_id: z.string(),
        kind: kindSchema.optional(),
        since: z.string().optional(),
        limit: limitSchema,
        cursor: cursorSchema,
      },
      annotations: readOnly,
    },
    (args) => run(() => store.getEntries(args)),
  );

  server.registerTool(
    "search",
    {
      description:
        "Case-insensitive substring search across all entries and run summaries, newest first.",
      inputSchema: {
        query: z.string(),
        agent_name: z.string().optional(),
        kind: kindSchema.optional(),
        limit: limitSchema,
      },
      annotations: readOnly,
    },
    (args) => run(() => store.search(args)),
  );

  return server;
}
