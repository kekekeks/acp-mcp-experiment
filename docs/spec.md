# ACP-to-MCP Bridge

> High-level specification for wrapping an [Agent Client Protocol](https://agentclientprotocol.com) agent as an [MCP](https://modelcontextprotocol.io) server, enabling orchestrator LLMs (expensive models) to delegate tasks to subagent LLMs (cheaper models).

## 1. Motivation

An orchestrator running an expensive model (e.g., Claude Code with Claude Opus) connects to an MCP server. That MCP server spawns a cheaper ACP-compatible agent (e.g., OpenCode with Haiku), exposes prompting as MCP tools, and routes results back. The orchestrator delegates isolated, well-scoped tasks to the subagent while maintaining visibility and control via MCP tool calls.

## 2. Architecture

```
┌──────────────────┐     MCP (stdio)    ┌──────────────────┐     ACP (stdio)    ┌──────────────────┐
│  Orchestrator    │ ◄────────────────► │  ACP-to-MCP      │ ◄────────────────► │  ACP Agent       │
│  (Claude Code)   │                    │  Bridge Server   │                    │  (OpenCode, etc) │
└──────────────────┘                    └──────────────────┘                    └──────────────────┘
                                                │
                                          reads/writes
                                                │
                                   ┌────────────▼───────────┐
                                   │ .acp-as-mcp/           │
                                   │   agent-sessions.json  │
                                   │   outputs/             │
                                   │     ses_xxx-turn-N.md  │
                                   │     oneshot-*.md       │
                                   └────────────────────────┘
```

- **Bridge server** is a single long-lived MCP server process. It spawns one ACP agent subprocess at startup and acts as an ACP **Client** — handling `initialize`, session lifecycle, and permission requests.
- **One ACP connection** per bridge server. Multiple concurrent sessions are multiplexed over the same ACP connection. ACP natively states: _"Each connection can support several concurrent sessions, so you can have multiple trains of thought going on at once."_
- **Session state** persists across MCP tool calls for dialog mode, scoped to the workspace via the session file.
- **Output files** are written to `.acp-as-mcp/outputs/`. MCP tool responses return a summary + file path instead of inline text, preventing context pollution for the orchestrator LLM.

## 3. Session Storage & Workspace Scoping

### 3.1 Default location

Sessions are stored in a file at the workspace root:

```
{cwd}/.acp-as-mcp/agent-sessions.json
```

The `.acp-as-mcp` directory is meant to be added to `.gitignore`. Each workspace has its own isolated session file — MCP instances in different directories cannot see each other's sessions.

### 3.2 Command-line interface

```
acp-mcp-bridge [flags]
  --cwd <path>              Working directory (default: current directory)
  --sessions-file <path>    Override session file location (default: {cwd}/.acp-as-mcp/agent-sessions.json)
  --model [alias:]modelId   Model alias and whitelist entry (repeatable)
  --require-permissions     Route ACP permission requests via MCP elicitation
```

### 3.3 File format

```json
{
  "workspace": "/home/user/project",
  "sessions": {
    "sess_abc123def456": {
      "agentName": "opencode",
      "model": "haiku",
      "createdAt": "2025-05-05T12:00:00Z",
      "lastActiveAt": "2025-05-05T12:30:00Z",
      "turnCount": 3,
      "title": "Fix auth middleware bug"
    }
  }
}
```

- `workspace` — the absolute `cwd` of the workspace, used for validation
- `sessions` — map of `sessionId` to session metadata
- `agentName` — from `agentInfo.name` in ACP `initialize` response
- `model` — the model ID last used for this session
- `title` — auto-generated or from `session_info_update` notification
- `createdAt`, `lastActiveAt` — ISO 8601 timestamps
- `turnCount` — number of prompt turns sent to this session (for output file naming)

### 3.4 Output storage

Agent responses are written to files rather than returned inline in MCP tool responses. This prevents the orchestrator's context from being polluted with large subagent outputs.

```
.acp-as-mcp/
├── agent-sessions.json
└── outputs/
    ├── ses_abc123-turn-001.md
    ├── ses_abc123-turn-002.md
    └── oneshot-20250505T120000.md
```

- **One-off prompts** (`agent_prompt`): saved as `outputs/oneshot-{timestamp}.md`
- **Session prompts** (`agent_session_new`, `agent_session_prompt`): saved as `outputs/{sessionId}-turn-{N}.md`
- Output files are plain markdown: all `agent_message_chunk` texts concatenated, with a metadata header (prompt, model, stop reason, duration)
- MCP tool responses return a **summary** (first ~200 chars, stop reason, tool call count) plus the **output path**
- The orchestrator can then use its own file reading tools to read the output in chunks, avoiding context bloat

### 3.5 Output cleanup

| Output type | Cleanup rule |
|---|---|
| One-off (`oneshot-*.md`) | Keep 10 most recent. Older files deleted on each new one-off prompt |
| Session outputs (`{sessionId}-turn-*.md`) | Deleted when the session is deleted via `agent_session_delete`. Preserved on `agent_session_close` |
| Session file entries | Auto-prune: keep 20 most-recent sessions (by `lastActiveAt`). Older entries removed on `agent_session_new` |

### 3.6 Scoping rules

- `agent_session_list` only returns sessions from the current workspace's session file
- `agent_session_load` verifies the `sessionId` exists in the current workspace's file before allowing the load. Returns error if session belongs to a different workspace
- `agent_session_new` writes a new entry into the current workspace's session file
- `agent_session_close` always removes the entry from the session file (regardless of whether the ACP agent supports `session/close`)

## 4. MCP Tool Definitions

All tools are exposed via MCP's `tools/list` with JSON Schema `inputSchema`. The MCP server declares the `tools` and `elicitation.form` capabilities.

### 4.1 `agent_prompt` — One-off prompt

Full lifecycle per call: `initialize` → `session/new` → (optionally `session/set_config_option` to set model) → `session/prompt` → collect all `session/update` → write output file → `session/close` (best effort) → return.

One-off sessions are NOT persisted in `agent-sessions.json` — they are ephemeral.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `prompt` | `string` | yes | The user message to send to the subagent |
| `model` | `string` | no | Model ID or alias (e.g., `"coder"`). Falls back to agent default if omitted |
| `cwd` | `string` | no | Working directory. Defaults to bridge server's working directory |

**Returns:**

| Field | Type | Description |
|---|---|---|
| `outputPath` | `string` | Path to the output file in `.acp-as-mcp/outputs/` |
| `summary` | `string` | First ~200 characters of the response, for quick preview |
| `stopReason` | `string` | Why the turn ended: `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled` |
| `toolCallCount` | `number` | How many tool calls were made during the turn |
| `outputLength` | `number` | Total character count of the full output |

**Behavior:**
1. If ACP connection not initialized, send `initialize` request
2. `session/new` with `cwd` (no MCP servers). Do NOT write to `agent-sessions.json`
3. If `model` provided (alias or raw ID), resolve alias and call `session/set_config_option` if agent supports it
4. `session/prompt` with the user message
5. Buffer all `session/update` notifications until `session/prompt` responds
6. Write full output to `.acp-as-mcp/outputs/oneshot-{ISO8601}.md`
7. Attempt `session/close` (ignore errors — not all agents support it)
8. Return summary + `outputPath`

### 4.2 `agent_session_new` — Create session + initial prompt

Creates a persistent session, sends an initial prompt, waits for completion, and returns the `sessionId` along with a summary and output file path. The session remains active for subsequent `agent_session_prompt` calls. Output is written to `.acp-as-mcp/outputs/{sessionId}-turn-001.md`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `prompt` | `string` | yes | Initial user message |
| `model` | `string` | no | Model ID or alias. Falls back to agent default |
| `cwd` | `string` | no | Working directory |

**Returns:**

| Field | Type | Description |
|---|---|---|
| `sessionId` | `string` | Unique session identifier for future `agent_session_prompt` calls |
| `outputPath` | `string` | Path to the output file in `.acp-as-mcp/outputs/` |
| `summary` | `string` | First ~200 characters of the response |
| `stopReason` | `string` | Why the turn ended |
| `toolCallCount` | `number` | How many tool calls were made |
| `outputLength` | `number` | Total character count of the full output |

**Behavior:**
1. `session/new` → gets `sessionId`
2. If `model` provided (alias or raw ID), resolve alias and call `session/set_config_option` if agent supports it
3. `session/prompt` with the user message
4. Buffer all `session/update` notifications
5. Write full output to `.acp-as-mcp/outputs/{sessionId}-turn-001.md`
6. Write session entry to `.acp-as-mcp/agent-sessions.json`
7. Return `sessionId` + summary + `outputPath` (session stays active)

### 4.3 `agent_session_prompt` — Continue session

Sends a new prompt in an existing session. Output is written to `.acp-as-mcp/outputs/{sessionId}-turn-{N}.md` where N is the turn number.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | yes | Session to continue |
| `prompt` | `string` | yes | User message |

**Returns:**

| Field | Type | Description |
|---|---|---|
| `outputPath` | `string` | Path to the output file |
| `summary` | `string` | First ~200 characters of the response |
| `stopReason` | `string` | Why the turn ended |
| `toolCallCount` | `number` | How many tool calls were made |
| `outputLength` | `number` | Total character count |

**Behavior:**
1. Verify `sessionId` exists in current workspace's session file
2. If the session is not currently loaded (e.g., after bridge restart), call `session/load` or `session/resume` to reactivate it
3. `session/prompt` on the ACP session
4. Buffer all `session/update` notifications
5. Write full output to `.acp-as-mcp/outputs/{sessionId}-turn-{N}.md`
6. Update `lastActiveAt` and `turnCount` in the session file

### 4.4 `agent_session_cancel` — Cancel ongoing prompt

Sends `session/cancel` notification. Non-blocking.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | yes | Session to cancel |

**Returns:** `{}`

### 4.5 `agent_session_close` — Close session

Removes a dialog session from the bridge's tracking. Attempts to call `session/close` on the ACP agent if supported, but always removes the session from the session file regardless. Session output files are preserved on disk.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | yes | Session to close |

**Returns:** `{}`

**Behavior:**
1. Verify `sessionId` exists in current workspace's session file
2. If agent advertises `sessionCapabilities.close`, call `session/close` on the ACP agent (ignore errors — many agents don't support this)
3. Always remove entry from `agent-sessions.json`
4. Output files remain in `.acp-as-mcp/outputs/` for future reference

<Note>
  **Not all ACP agents support `session/close`.** OpenCode returns `-32601 Method not found`.
  The bridge considers the session "closed" once removed from `agent-sessions.json`, regardless
  of ACP agent support. The session may persist in the ACP agent's memory until the process exits;
  this is harmless.
</Note>

### 4.6 `agent_session_delete` — Delete session permanently

Requests permanent deletion of a session. Only exposed if the agent advertises `sessionCapabilities.delete` (an ACP RFD, not yet in the stable spec). Removes the session from both the ACP agent and the session file. Also deletes associated output files.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | yes | Session to permanently delete |

**Returns:** `{}`

**Behavior:**
1. Verify `sessionId` exists in current workspace's session file
2. Call `session/delete` on the ACP agent
3. Remove entry from `agent-sessions.json`
4. Remove output files from `.acp-as-mcp/outputs/` for this session

### 4.7 `agent_session_fork` — Fork session

Creates an independent copy of an existing session. Only exposed if the agent advertises `sessionCapabilities.fork` (OpenCode supports this). The forked session starts with a copy of the conversation history and can diverge independently.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | yes | Source session to fork from |

**Returns:**

| Field | Type | Description |
|---|---|---|
| `sessionId` | `string` | ID of the newly forked session |

**Behavior:**
1. Verify source `sessionId` exists in current workspace's session file
2. Call `session/fork` on the ACP agent
3. Write new session entry to `agent-sessions.json` (copies `model` from source)
4. Return new `sessionId`

### 4.8 `agent_session_list` — List workspace sessions

Returns sessions known in the current workspace.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `cwd` | `string` | no | Filter by working directory. Defaults to current workspace |

**Returns:**

| Field | Type | Description |
|---|---|---|
| `sessions` | `SessionInfo[]` | Array of `{ sessionId, model, title, createdAt, lastActiveAt }` |

**Behavior:**
1. Read `.acp-as-mcp/agent-sessions.json` for the current workspace
2. Return the `sessions` map as an array of metadata objects
3. Optionally merge with ACP's `session/list` if the agent supports it and sessions are active in-memory but not yet persisted

### 4.9 `agent_session_load` — Resume session

Loads a previous session via `session/load` (replays conversation history via `session/update`), then returns. The session is ready for `agent_session_prompt`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | yes | Session to resume |

**Returns:** `{}`

**Behavior:**
1. Verify `sessionId` exists in current workspace's session file
2. Call `session/load` with the same `cwd` as when created
3. ACP agent replays history via `session/update` notifications (bridge discards them — orchestrator doesn't need replay)
4. Return when `session/load` responds
5. Session is now active and ready for `agent_session_prompt`

### 4.10 `agent_list_models` — List available models

Returns the filtered list of models available for use, based on the ACP agent's `configOptions` with `category: "model"`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `cwd` | `string` | no | Working directory for probe session |

**Returns:**

| Field | Type | Description |
|---|---|---|
| `models` | `ModelInfo[]` | Array of `{ id, name, description }`. `id` is the alias (or raw model ID if no alias defined) |

**Behavior:**
1. Create a temporary probe session via `session/new`
2. Read `configOptions` from the response
3. If `--model` flags were provided, filter to only listed models; resolve aliases to model IDs for lookup
4. Apply alias mapping: models with aliases use the alias as `id`, raw model IDs used as-is
5. Attempt `session/close` on the probe session (best effort)
6. Return remaining models

## 5. Model Filtering

### 5.1 `--model` flag

Models are configured via the `--model` CLI flag. Each flag serves as both an **allowlist entry** and optionally an **alias definition**.

```
# Alias + model ID
--model coder:haiku

# Alias + model ID
--model reviewer:deepseek/deepseek-chat-v4

# Bare model ID (available under its own name)
--model qwen-coder-123
```

- **`--model alias:modelId`** — Maps the alias `alias` to the underlying ACP model `modelId`. The orchestrator uses `alias` in tool parameters. The alias is case-insensitive.
- **`--model modelId`** — Bare model ID, available under its own name.
- When `--model` is provided at least once, only the specified models are available (serves as an allowlist). Any models reported by the ACP agent but not listed via `--model` are excluded.
- When no `--model` flags are provided, all models reported by the ACP agent are available under their raw IDs (no filtering, no aliases).
- The bridge resolves aliases when calling `session/set_config_option` on the ACP agent.
- `agent_list_models` returns aliases as model `id` fields, with the underlying model name in the description.

### 5.2 Example

```
acp-mcp-bridge --model coder:haiku --model reviewer:deepseek/deepseek-chat-v4
```

`agent_list_models` returns:

```json
{
  "models": [
    {
      "id": "coder",
      "name": "Coder (haiku)",
      "description": "Fast, cost-effective model for implementation"
    },
    {
      "id": "reviewer",
      "name": "Reviewer (deepseek-chat-v4)",
      "description": "Powerful model for code review"
    }
  ]
}
```

`agent_prompt(model: "coder", prompt: "fix the bug")` resolves `coder` → `haiku` internally.

## 6. Permission Handling via MCP Elicitation

ACP agents may call `session/request_permission` during a prompt turn when they need authorization for a tool call. The bridge server handles this in one of two modes, controlled by the `--require-permissions` command-line flag.

### 6.1 Auto-approve (default)

All permission requests are auto-approved with `allow_once`. Used when `--require-permissions` is not passed. Best for subagent use where the orchestrator trusts the subagent.

### 6.2 Elicit (`--require-permissions`)

When `--require-permissions` is passed, permission requests are routed to the orchestrator's user via MCP `elicitation/create` (form mode). The bridge declares `elicitation.form` capability. Decisions are tracked **in-memory per session** — each session has its own permission state, lost on bridge restart.

**Flow:**
1. ACP agent sends `session/request_permission` with tool call details and permission options
2. Bridge translates to MCP elicitation request:
   ```json
   {
     "mode": "form",
     "message": "Agent '{agentName}' wants to: {toolCall.title} (kind: {toolCall.kind})",
     "requestedSchema": {
       "type": "object",
       "properties": {
         "decision": {
           "type": "string",
           "title": "Permission",
           "description": "Allow or reject this tool call",
           "oneOf": [
             { "const": "allow_once", "title": "Allow once" },
             { "const": "allow_always", "title": "Allow always (this session)" },
             { "const": "reject_once", "title": "Reject once" }
           ],
           "default": "allow_once"
         }
       },
       "required": ["decision"]
     }
   }
   ```
3. Orchestrator client presents the prompt to the user
4. User response is mapped back: `"allow_once"` → `{ outcome: { outcome: "selected", optionId: "allow-once" } }`; `"reject_once"` → `{ outcome: { outcome: "selected", optionId: "reject-once" } }`; `decline`/`cancel` → `{ outcome: { outcome: "cancelled" } }`
5. Bridge sends response back to ACP agent
6. `"allow_always"` is tracked per-session in-memory — subsequent same-kind tool calls skip elicitation

## 7. Output Strategy: Files Over Inline Text

### 7.1 Problem: context pollution

MCP tool results are passed back to the orchestrator LLM as part of its context window. Large subagent outputs (which can include full code blocks, diffs, terminal outputs) consume tokens, increase cost, and dilute the orchestrator's attention.

### 7.2 Solution: write output to files, return a summary

The bridge writes subagent responses to files in `.acp-as-mcp/outputs/` and returns metadata (summary, path, stop reason) in the MCP tool response. The orchestrator can then:

1. Read the summary to decide if the output is relevant
2. Use its own file reading tool to read the output file in full or in chunks
3. Reference specific output files in subsequent prompts to the subagent

**Output file format** (markdown):

```markdown
# Agent Response — {sessionId} turn {N}
**Prompt:** {truncated prompt}
**Model:** {model}
**Stop reason:** {stopReason}
**Duration:** {elapsed}

---

{all agent_message_chunk texts concatenated in order}
```

### 7.3 One-off vs dialog output paths

| Call | Output file |
|---|---|
| `agent_prompt` | `.acp-as-mcp/outputs/oneshot-{ISO8601}.md` |
| `agent_session_new` | `.acp-as-mcp/outputs/{sessionId}-turn-001.md` |
| `agent_session_prompt` (Nth call) | `.acp-as-mcp/outputs/{sessionId}-turn-{N}.md` |

### 7.4 Cleanup

- `agent_session_delete` removes all output files for the deleted session
- `agent_session_close` preserves output files (the orchestrator may still want to reference them)
- One-off outputs: only the 10 most recent are kept; older `oneshot-*.md` files are deleted on each new one-off call
- Session file: auto-pruned to 20 most-recent sessions on `agent_session_new`

### 7.5 Resolved: MCP resources for outputs

Not planned. The orchestrator already has file reading tools — no need to duplicate output access via MCP resources.

## 8. Error Handling

### 8.1 ACP → MCP error mapping

| ACP Error / Scenario | MCP Response |
|---|---|
| ACP agent process crashes or fails to spawn | `isError: true`, `text`: "ACP agent process terminated unexpectedly: {details}" |
| `session/prompt` timeout (configurable, default 300s) | `isError: true`, `text`: "Prompt timed out after {n} seconds" |
| Invalid `sessionId` (not in session file or agent doesn't recognize it) | `isError: true`, `text`: "Session '{id}' not found in current workspace" |
| Invalid `model` (not in filtered list) | `isError: true`, `text`: "Model '{id}' is not in the allowed model list. Available: {comma-separated list}" |
| ACP authentication required (`auth_required` error from `session/new`) | `isError: true`, `text`: "ACP agent requires authentication. Configure auth credentials in the bridge config" |
| Protocol version mismatch | `isError: true`, `text`: "ACP protocol version mismatch. Agent supports v{X}, bridge supports v{Y}" |
| `stopReason: "refusal"` | `isError: true`, `text`: "Agent refused to continue: {last message from agent}" |
| `stopReason: "cancelled"` | Not an error — returned as normal response with `stopReason: "cancelled"` |

### 8.2 Timeouts

- Configurable prompt timeout via `ACP_BRIDGE_PROMPT_TIMEOUT` (seconds, default: 300)
- If `session/prompt` does not respond within the timeout, the bridge sends `session/cancel` and returns a timeout error
- The session remains active — orchestrator can retry or close

### 8.3 Recovery

- If the ACP agent subprocess crashes, the bridge attempts to respawn it on the next tool call
- Sessions active in the crashed process are marked as needing reload — the session file retains their metadata but `agent_session_prompt` will first re-load via `session/load` before sending the prompt
- If the respawn fails (e.g., agent binary not found), subsequent tool calls return errors until the issue is resolved

## 9. ACP Connection Lifecycle

```
Bridge Startup:
  └─ Start MCP server on stdio
  └─ Spawn ACP agent subprocess (e.g., opencode acp --cwd <workspace>)
  └─ Send initialize request with clientCapabilities (no fs, no terminal → the orchestrator provides those)
  └─ Store agentInfo, agentCapabilities, configOptions (for model list)
  └─ Create .acp-as-mcp/ directory if not present

Per agent_prompt call (one-off, NOT persisted):
  └─ Ensure ACP connection is alive (respawn if needed, re-initialize)
  └─ session/new → (optionally session/set_config_option for model) → session/prompt
  └─ Collect session/update notifications, handle permissions
  └─ Write output to .acp-as-mcp/outputs/oneshot-{timestamp}.md
  └─ Prune oneshot-*.md files to 10 most recent
  └─ Attempt session/close (best effort — ignore unsupported errors)
  └─ Return summary + outputPath

Per agent_session_new call (persisted):
  └─ session/new → (optionally session/set_config_option for model) → session/prompt
  └─ Collect session/update notifications, handle permissions
  └─ Write output to .acp-as-mcp/outputs/{sessionId}-turn-001.md
  └─ Prune agent-sessions.json to 20 most-recent sessions
  └─ Write entry to agent-sessions.json
  └─ Return sessionId + summary + outputPath

Per agent_session_prompt call:
  └─ Verify session exists in session file
  └─ If session not loaded in agent (e.g., after restart): session/load or session/resume
  └─ session/prompt → collect updates
  └─ Write output to .acp-as-mcp/outputs/{sessionId}-turn-{N}.md
  └─ Update lastActiveAt and turnCount in session file
  └─ Return summary + outputPath

Per agent_session_close:
  └─ Attempt session/close on ACP agent (best effort)
  └─ Always remove from agent-sessions.json
  └─ Preserve output files

Per agent_session_delete (if supported by agent):
  └─ Call session/delete on ACP agent
  └─ Remove from agent-sessions.json
  └─ Delete output files from .acp-as-mcp/outputs/

Per agent_session_fork:
  └─ Verify source session exists in session file
  └─ Call session/fork on ACP agent
  └─ Write new entry to agent-sessions.json (copies model from source)
  └─ Return new sessionId

Bridge Shutdown:
  └─ Attempt session/close on all tracked sessions (best effort)
  └─ Send SIGTERM to ACP subprocess
  └─ Exit
```

## 10. Resolved Design Decisions

| # | Question | Decision |
|---|---|---|
| 1 | Output file lifecycle | One-off: keep 10 most recent. Session: deleted with session. Auto-prune session file to 20 most-recent |
| 2 | MCP resources for outputs | No. Orchestrator uses its own file reading tools |
| 3 | Multiple ACP agent types | One agent type per bridge instance for v1 |
| 4 | Context files and images | Plain `string` prompt only for v1 |
| 5 | Session forks | Exposed as `agent_session_fork` |
| 6 | Session auto-cleanup | Auto-prune to 20 most-recent sessions |
| 7 | Permission persistence | In-memory per-session. Auto-approve by default. `--require-permissions` flag for elicitation mode |
| 8 | MCP server passthrough | No. Bridge does not forward orchestrator's MCP servers |
| 9 | `session/delete` stability | Exposed when agent supports it. Bridge always removes from session file regardless of ACP agent behavior |
| 10 | `session/close` support | Best-effort. Bridge removes from session file regardless. Session accumulation in agent memory is acceptable for v1 |
| 11 | Model naming | `--model [alias:]modelId` CLI flag. Acts as both alias mapping and allowlist. No config file required |
| 12 | Prompt format | Plain text string. ContentBlock array (images, resources) deferred to v2 |
