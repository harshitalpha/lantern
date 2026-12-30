# Lantern — Step 1 verification

Dec 11, 2026. Checked against the current Claude Code docs (code.claude.com: hooks, mcp, env-vars,
plugins reference, plugin CLI, marketplaces, sessions, Agent SDK TS/Python) and against the installed
CLI binary (Claude Code 2.1.332), whose bundled JS shows the real defaults.

| # | Assumption | Verdict | Affects |
|---|---|---|---|
| 1 | PostToolUse can add context Claude sees next | **Holds** | v4 inbox |
| 2 | Stop hook can block with a reason; long timeout for listen mode | **Holds, with a cap** | v4 listen mode |
| 3 | A blocking MCP call can stay open until the user answers | **Partly holds** (auto-backgrounding) | **v0 `ask_user`** |
| 4 | One user-level plugin registers MCP + hooks + skill everywhere | **Holds** | v0 install |
| 5 | Hooks and MCP calls carry a session id | **Partly holds** (MCP id goes stale after `/clear`) | v3/v4 routing |
| 6 | Agent SDK can start/resume a session in a folder | **Holds** | Later (New session) |

## 1. PostToolUse → extra context — holds

- Output `{"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "..."}}`.
  Docs: "String added to Claude's context alongside the tool result."
- `{"decision": "block", "reason": "..."}` also works: "adds the reason next to the tool result."
- Plain stdout is **not** shown to Claude for PostToolUse; use JSON.
- Fires for MCP tools too (matcher `mcp__.*`).

## 2. Stop hook — holds, with a cap

- `{"decision": "block", "reason": "..."}` keeps Claude working; `reason` is what Claude acts on.
  Exit code 2 + stderr is the fallback.
- `stop_hook_active: true` in the input when the turn is already continuing because of a Stop hook.
- **Cap:** after 8 consecutive blocks Claude Code overrides the next one
  (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, default 8 in the binary). The counter resets whenever Claude calls a tool,
  so delivering a message (Claude then acts with tools) does not run into it.
- **Timeout:** default 600 s for command hooks; per-hook `timeout` field, in **seconds**. No documented
  maximum (a plugin on this machine already ships a 900 s hook).
- Also in the binary but **not in the docs**: hook flags `async` and `asyncRewake` ("runs in background and
  wakes the model on exit code 2"). This could deliver messages to an idle session without holding the turn
  open. It's undocumented, so I won't depend on it without asking (see v4 below).

## 3. Blocking MCP tool call — partly holds

Timeouts are not the problem:

- Hard cap per call: server `timeout` (ms, ≥1000) → `MCP_TOOL_TIMEOUT` → default **100,000,000 ms (~28 h)**.
  Binary: `(e.timeout>=1000?e.timeout:void 0) ?? MCP_TOOL_TIMEOUT ?? 1e8`.
- Per server: **yes**, `"timeout": <ms>` on the server entry. Docs: "overrides MCP_TOOL_TIMEOUT".
- Idle timeout (no response and no progress): 30 min for stdio (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`);
  progress notifications reset it; the server `timeout` raises it too.

**But in an interactive session, Claude Code auto-backgrounds a long MCP call.** Docs: an MCP call in the
main conversation that runs past `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` (default 120,000 ms) "moves to a
background task. Claude keeps working." There is no per-server opt-out for stdio servers (only the global env
var, or SDK-type servers). So "hold the call until the user answers" only holds for about 2 minutes; after
that Claude is no longer blocked.

**Decision (Dec 12, approved):** hold-and-re-wait.
`ask_user` with `blocking: true` holds up to ~100 s (under the 2-min threshold). If the user hasn't answered,
it returns `{"status": "waiting", "question_id"}` and the tool description tells Claude to call
`wait_for_answer(question_id)`, which holds another ~100 s, and so on. The question stays on the dashboard the
whole time; `timeout_seconds` / `on_timeout` still apply across the whole wait. Cost: one small model turn
per ~100 s of waiting. Works with no global settings changes.

## 4. User-level plugin — holds

- Layout: `.claude-plugin/plugin.json` (`name` required), `hooks/hooks.json` (events under a top-level
  `"hooks"` key), `.mcp.json` at plugin root (or `mcpServers` in plugin.json), `skills/<name>/SKILL.md`.
- `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`, `${CLAUDE_PROJECT_DIR}` are exported to hook commands
  and stdio MCP servers.
- Install without publishing: a local marketplace (a folder with `.claude-plugin/marketplace.json`), then
  `claude plugin marketplace add <dir>` and `claude plugin install lantern@<marketplace>`. Default scope
  is user ("every project on this machine"). Install needs a TTY or `-y`, and `-y` is ignored when run from
  inside a Claude session, so **you run the install yourself**. `--plugin-dir <path>` loads it for one session.
- Naming: plugin MCP servers are `plugin:lantern:lantern`; tools are `mcp__plugin_lantern_lantern__ask_user`,
  so no name clashes with other plugins (no `lantern_` prefix needed).
- Interaction with a project's own setup: MCP precedence is local > project > user > plugin, but a project
  `.mcp.json` server named `lantern` and the plugin server have **different names, so both load**. All
  matching hooks from every source run in parallel. So "project setup wins" has to be done by Lantern itself:
  the global hooks and the global MCP server check for a committed project setup and go quiet
  (hooks exit 0, MCP server lists no tools).

## 5. Session identity — partly holds

- Every hook gets `session_id` on stdin, plus `transcript_path`, `cwd`, `hook_event_name`, `permission_mode`.
- Stdio MCP servers get `CLAUDE_CODE_SESSION_ID` in their environment, **but it's the id at spawn time**:
  after `/clear` the hooks see a new session id and the MCP server keeps the old one. Nothing session-related
  in `_meta` or initialize params (docs silent).
- **Workaround (no design change):** the hook and the MCP server are both children of the same `claude`
  process. The MCP server registers its parent pid with the daemon; hooks send their ancestor pids. The daemon
  maps "Claude process → current session id", which survives `/clear`. Routing goes by that mapping.

## 6. Agent SDK — holds

- `@anthropic-ai/claude-agent-sdk` (npm) / `claude-agent-sdk` (pip): `query({prompt, options: {cwd, resume,
  forkSession, settingSources, permissionMode, plugins: [{type: "local", path}]}})`.
- Settings files (user/project hooks, MCP) load by default; installed plugins are **not** auto-loaded, so the
  daemon must pass Lantern's plugin path explicitly.
- Such a session runs headless inside the daemon, not in a terminal, but can be picked up later with
  `claude --resume <session-id>`.

## Decisions taken without asking (no design change)

- **Process layout:** one daemon per project folder (HTTP + WebSocket on 127.0.0.1, token-protected); each
  Claude session's stdio MCP server is a thin client of that daemon. This is the only way to get "one process
  serves both sides" when Claude Code spawns one MCP process per session.
- **Zero runtime dependencies:** Node ≥ 22 built-ins only (`node:sqlite`, `node:http`, a small built-in
  WebSocket and MCP JSON-RPC implementation). The plugin works straight from the folder, with no `npm install`.
- **Dashboard:** plain HTML/CSS/JS served by the daemon, styled after the mockup; no build step, no CDN.

## To ask before later slices

- **v4 listen mode:** a Stop hook that waits N minutes (documented, holds the turn open; terminal input waits)
  vs the undocumented `asyncRewake` background hook (session returns to the prompt and is woken by a message).
