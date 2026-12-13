# plenum-mcp

An MCP server that stores what agents do, so any agent that connects can read what every other agent has done. See [docs/spec.md](docs/spec.md).

## Run

```sh
npm install
npm run build
node dist/index.js        # stdio transport
```

Data is stored in SQLite at `~/.plenum/plenum.db`. Override with `PLENUM_DB=/path/to/file.db`.

Connect from an MCP client (example for Claude Code):

```sh
claude mcp add plenum -- node /absolute/path/to/plenum-mcp/dist/index.js
```

## Tools

| Tool | Purpose |
|---|---|
| `start_run` | Begin a run under a self-chosen agent name |
| `add_entry` | Append progress / decision / file_change / blocker / output / note |
| `end_run` | Finish a run (completed or failed) with a summary |
| `list_agents` | Index of all agents |
| `list_runs` | Index of runs, filterable and paginated |
| `get_run` | One run with its summary |
| `get_entries` | Entries of a run, paginated |
| `search` | Substring search over entries and summaries |

## Automatic capture (Claude Code hooks)

Agents do not have to remember to log anything. A hook records their work and shows them what other agents did.

```sh
node dist/index.js hook-config      # prints a ready-made "hooks" settings block
```

Merge the printed block into `.claude/settings.json` (project) or `~/.claude/settings.json` (all projects), and set a name per agent:

```sh
PLENUM_AGENT_NAME=backend-agent claude
```

Without `PLENUM_AGENT_NAME`, the agent is named after the working directory.

| Event | What Plenum does |
|---|---|
| SessionStart | Creates the session's run and injects a briefing: its own `run_id` and the recent work of other agents |
| PostToolUse (Write, Edit, MultiEdit) | Records the file change; Write includes the content (first 3000 chars) |
| PostToolUse / PostToolUseFailure (Bash) | Records tests, builds, installs and git history changes, and failures of those. Other commands are skipped |
| SessionEnd | Ends the run with a generated summary, unless the agent already ended it |

Hook entries are tagged `source: "hook"`. The hook never blocks the agent: errors go to stderr and it exits 0. It writes straight to the SQLite file, so no server process is needed for local use. Use the same `PLENUM_DB` for hooks and the MCP server.

## Develop

```sh
npm test
npm run typecheck
```
