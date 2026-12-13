import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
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

export function createServer(store: Store): McpServer {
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
        "Start a working session under an agent name you choose (lowercase letters, digits, - and _). " +
        "Reuse the same name every time so your history accumulates. Returns a run_id for later calls.",
      inputSchema: {
        agent_name: z.string().describe("Your self-chosen name, e.g. backend-agent"),
        goal: z.string().describe("Short statement of what this run is trying to do"),
        description: z
          .string()
          .optional()
          .describe("What this agent is for; updates the agent's description"),
      },
    },
    (args) => run(() => store.startRun(args)),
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
    (args) => run(() => store.addEntry(args)),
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
    (args) => run(() => store.endRun(args)),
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
