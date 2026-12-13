# Plenum: Phase 0 Specification (Foundation)

Status: draft. Technology-agnostic by design; no language, database or framework is chosen here.

## 1. Purpose

Plenum is an MCP server that stores what agents do, so any agent that connects can read what every other agent, past or present, has done.

### Goals
- Agents can record their work into a durable store.
- Any connecting agent can read everything in the store.
- Reads are layered (index, then summary, then detail) so a new agent is not flooded with context.

### Non-goals (deferred)
- Retention and persistence policy
- Project or org scoping (everything is one global pool for now)
- Access control or per-agent privacy (everything is readable by everyone)
- Claims, leases and collision avoidance
- Versioned contracts and trust statuses
- Automatic capture through hooks (agents call the write tools themselves)
- Summarization and compaction workers
- Developer UI

## 2. Concepts and data model

Hierarchy: **Agent → Run → Entry**, with a **Summary** on each Run.

### Agent
Identified by a **name the agent chooses for itself**.

| Field | Notes |
|---|---|
| `name` | Unique key. Lowercase letters, digits, `-` and `_`, 1 to 64 chars. Example: `backend-agent`. |
| `description` | Optional. What this agent is for. Set on first use and updatable. |
| `created_at` | Set when the name is first seen. |

Naming rules:
- Names are claimed implicitly the first time an agent starts a run under that name. There is no registration step.
- The same name always means the same agent across runs. This is how history accumulates under one identity.
- Names are not authenticated. Any agent can use any name. This is acceptable for the foundation and is the first thing to revisit when scoping and access control arrive.
- Two runs under the same name may be active at once. They are told apart by run ID, not by name.

### Run
One working session by an agent.

| Field | Notes |
|---|---|
| `run_id` | Assigned by Plenum. Opaque and unique. |
| `agent_name` | Owner. |
| `goal` | Short statement of what this run is trying to do. |
| `status` | `active`, `completed` or `failed`. |
| `started_at` | Set on creation. |
| `ended_at` | Set when the run is completed or failed. |
| `summary` | Written by the agent when it ends the run. Empty while active. |

State machine: `active` → `completed` or `failed`. Both end states are final. Entries cannot be added to an ended run.

### Entry
A timestamped item inside a run.

| Field | Notes |
|---|---|
| `entry_id` | Assigned by Plenum. Increases in order within the whole store. |
| `run_id` | Parent run. |
| `kind` | One of: `progress`, `decision`, `file_change`, `blocker`, `output`, `note`. |
| `content` | Free-form text. |
| `refs` | Optional list of strings, such as file paths or entry IDs, for later lookup. |
| `created_at` | Set on creation. |

Entries are append-only. They are never edited or deleted.

## 3. Capabilities

Names here describe intent. Final tool names are decided in the MCP surface phase.

### Write
| Capability | Input | Output | Errors |
|---|---|---|---|
| **start_run** | `agent_name`, `goal`, optional `description` | `run_id` | invalid name |
| **add_entry** | `run_id`, `kind`, `content`, optional `refs` | `entry_id` | unknown run, run already ended, invalid kind |
| **end_run** | `run_id`, `status` (`completed` or `failed`), `summary` | confirmation | unknown run, run already ended, summary empty |

### Read
| Capability | Input | Output |
|---|---|---|
| **list_agents** | none | Index: each agent's name, description, run counts by status, last activity time |
| **list_runs** | optional `agent_name`, `status`, `limit`, `cursor` | Index of runs: `run_id`, agent, goal, status, timestamps. Newest first. No summaries or entries. |
| **get_run** | `run_id` | The run, including its summary and a count of entries. No entry bodies. |
| **get_entries** | `run_id`, optional `kind`, `since`, `limit`, `cursor` | Entries of that run, oldest first, paginated |
| **search** | `query`, optional `agent_name`, `kind`, `limit` | Matching entries and run summaries, each with its `run_id` and agent |

## 4. How a connecting agent catches up

Recommended read order, which also keeps context small:
1. `list_agents` to see who exists and how active they are.
2. `list_runs` (optionally filtered) to find the relevant runs.
3. `get_run` for the summaries that matter.
4. `get_entries` or `search` only when detail is needed.

Rules that keep this workable:
- Every list call is paginated with a default limit. No call returns the entire store.
- Index calls never include entry bodies.
- Entry content has a maximum size. Larger content is rejected so one run cannot swamp a read.

## 5. Invariants

1. Entries are append-only. History is never rewritten.
2. An ended run is immutable except for being read.
3. Every record has a creation timestamp set by Plenum, not by the agent.
4. A name maps to exactly one agent record.
5. Reads never modify state.
6. An agent that never ends its run leaves it `active` forever. Handling stale runs is deferred, but readers must treat `active` as "possibly abandoned".

## 6. Open items for later phases

- Auth and name ownership, so a name cannot be spoofed
- Project and org scoping
- Retention policy
- Stale-run detection
- Hook-based capture so agents do not have to self-report
- Whether `kind` should become extensible
- Exact size limits and default page sizes
