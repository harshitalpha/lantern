# Lantern

A Claude Code plugin that moves the conversation with Claude out of the terminal and into a localhost
dashboard. Design: [Lantern — backend design.md](Lantern%20—%20backend%20design.md) ·
testing: [Lantern — testing plan.md](Lantern%20—%20testing%20plan.md) ·
platform checks: [STEP1-VERIFICATION.md](STEP1-VERIFICATION.md).

**Status: all slices are built** (v0 to v4; see "Decisions to confirm" below for what differs from the design).

- **v0 questions:** Claude asks through `ask_user`; you answer or let Claude decide. Non-blocking questions let it go
  ahead with its pick while you Keep or Change it.
- **v1 documents:** Claude publishes through `publish_artifact`; you read, select text to comment, Send to Claude,
  approve a version, diff and restore.
- **v2 templates and decisions:** PRD, design doc, LLD, API spec, ADR and data schema are structured templates
  (a project can override them). The API spec has a sequence window per API with step comments; the data schema draws
  an ER diagram. Decisions are ADRs, with provisional ones from "went ahead" questions.
- **v3 plan, tests, activity:** a phase board, test results read from Claude's test output, and a filterable timeline.
- **v4 inbox, voice, listen mode:** a command bar (Auto / one session / All / New session, text or microphone),
  delivered through hooks; Pause Claude; Listen mode.

## Requirements

- Node.js 22.13+ (uses the built-in `node:sqlite`; no npm packages, no build step)
- Claude Code with plugin support

## Install

One line. Replace `harshitalpha/lantern` with the GitHub repository that hosts this folder (see "Publishing" below).

```sh
# machine: every project on this laptop (the default)
curl -fsSL https://raw.githubusercontent.com/harshitalpha/lantern/main/install.sh | sh

# project: everyone who works in this repo (run inside the repo, then commit .claude/settings.json)
curl -fsSL https://raw.githubusercontent.com/harshitalpha/lantern/main/install.sh | sh -s -- --scope project

# folder: only you, only this repo (nothing tracked by git changes)
curl -fsSL https://raw.githubusercontent.com/harshitalpha/lantern/main/install.sh | sh -s -- --scope local
```

Plugin only, no script (needs Claude Code 2.1.292+; `claude plugin install lantern --marketplace harshitalpha/lantern --scope user|project|local`).
From a checkout of this repo: `sh install.sh` (same flags), or `node plugin/bin/lantern.js install`.

Flags: `--scope user|project|local`, `--dry-run` (print every step, change nothing), `--yes`, `--force` (allow a folder
that isn't a git repo), `--version <tag>`, `--from <tarball>` (offline), `--fallback plugin-dir|repo|standalone|none`.
Re-running is safe. Installing never creates `.lantern/`.

The script checks Claude Code and Node first (and stops without changing anything if they're missing), links the
`lantern` command into `~/.local/bin`, runs `claude plugin install`, then `lantern doctor`.
If a machine blocks plugin installs, it falls back to `claude --plugin-dir ~/.lantern/plugin.zip` (nothing installed);
`--fallback repo` copies the plugin into `.claude/skills/lantern/`; `--fallback standalone` writes `.mcp.json` and the
hooks into `.claude/settings.json`.

Other commands: `lantern doctor` (pass/fail with a fix for each failure), `lantern upgrade`,
`lantern uninstall [--scope ...]` (never deletes `.lantern/` or `docs/`), `lantern init --standalone`.
After changing the plugin's code in a checkout, run `lantern upgrade` and `lantern stop` in projects with a running dashboard.
To try it for one session without installing: `claude --plugin-dir /path/to/lentern/plugin`.

### Publishing (once)

The one-liner needs the repo on GitHub with `.claude-plugin/marketplace.json` and `install.sh` at its root (both are here).
Push this folder, then replace `harshitalpha` above. Until then, use `sh install.sh` from a checkout, or set
`LANTERN_REPO=harshitalpha/lantern` for the script. Deviation from the spec: `lantern` is a Node script (Node 22.13+) rather than a
downloaded binary, so the script clones the repo into `~/.lantern/lantern` instead of downloading one.

## Lantern Hub

One window for every Lantern project on the machine (design: [Lantern Hub — backend design.md](Lantern%20Hub%20—%20backend%20design.md)).

```sh
lantern hub            # starts the hub in the background and opens it in your browser
lantern hub --stop     # stop the hub (projects keep running)
lantern list [--json]  # the same list in the terminal
```

- **Finds projects by itself:** every project registers in `~/.lantern/registry/<id>.json` the first time `.lantern/` is
  created; every running daemon writes `~/.lantern/run/<id>.json` (pid, port, token, heartbeat every 10 s, mode 600).
  A run file with a dead pid or a heartbeat older than 30 s counts as stopped and is removed. Projects in the system
  temp folder are not registered (so tests and throwaway demos don't clutter it) unless `LANTERN_HOME` is set.
- **The list:** running or stopped, phase, sessions, blocking questions, files waiting for review, failing tests, last
  activity; filters (All, Needs you, Running, Stopped, by repo) and search. Stopped projects show their last known counts.
- **Actions:** Open dashboard (starts the daemon first if needed), Start, Stop (asks first if a session is mid-task or a
  question is open), open in terminal / editor, Reveal folder, Pin, Locate a moved folder, Forget (removes the registry entry
  only; never touches the folder, `.lantern/` or `docs/`).
- **New Lantern:** pick an existing folder or create one (optionally `git init`), name it, optionally say what to build, and
  start Claude in your terminal, in the background (`claude -p`), or not yet. The dashboard opens on Questions.
- **Notifications:** a system notification when a session asks a blocking question, a document is ready for review, or tests
  start failing (macOS `osascript`, Linux `notify-send`); per kind in Settings, or muted per project in `~/.lantern/hub.json`.
- **Menu-bar view:** `#tray` in the hub (the compact popover from the design): waiting-on-you items, running projects,
  Open Hub, New Lantern, Notifications, Quit.
- Daemon additions: `GET /api/summary`, `POST /api/daemon/shutdown` (`{force}`), and the CLI `open <folder> --no-browser`,
  `init <folder> --name`, `stop [<folder>]`, `list`.

Deviation from the design: the hub is a Node app that serves its UI on `127.0.0.1` (its own token, `~/.lantern/hub-run.json`),
not a Tauri app, because no Rust toolchain was available and Lantern has no dependencies. There is therefore no native
menu-bar icon, badge or launch-at-login; the UI only talks to the hub server (never to daemons), so a Tauri shell can wrap it later.

## Use

- Start `claude` in any folder. Nothing is created until Claude first asks you a blocking question;
  then `.lantern/` appears and the session prints the dashboard link.
- `lantern open`: set up the current folder now, start its daemon and open the dashboard.
- `lantern status` / `lantern stop`: the folder's daemon and its sessions.
- `lantern off` / `lantern on`: opt a folder out (`.lantern-off`) and back in.

Commit `.lantern/lantern.json` (and later `.lantern/templates/`); `.lantern/.gitignore` ignores the rest.

## How it fits together

```
claude (per terminal) ─┬─ stdio ─ lantern mcp ──┐
                       └─ hooks ─ lantern hook ─┤ HTTP + token
                                                ▼
                         lantern daemon (one per project folder, 127.0.0.1)
                         ├─ .lantern/lantern.db (SQLite, single writer)
                         └─ dashboard: REST /api, live events on /ws
```

- **Blocking `ask_user`** holds for up to ~100 s, then returns `status: "waiting"`, and Claude calls
  `wait_for_answer` again. Claude Code backgrounds MCP calls that run past 120 s, so a single call can't
  just hold until you answer (see STEP1-VERIFICATION.md, item 3).
- **Sessions** are matched by their `claude` process, so routing stays right after `/clear`.
- **Security:** binds 127.0.0.1 only; every API call needs the per-project token from `.lantern/token`;
  the browser gets it once via `?t=` and keeps it in a port-scoped, HttpOnly, SameSite=Strict cookie;
  foreign `Host` headers and non-JSON POSTs are refused.

## What Claude gets

Tools (12): `get_project_context`, `ask_user`, `wait_for_answer`, `get_answers`, `publish_artifact`, `list_templates`,
`check_inbox`, `get_feedback`, `reply_comment`, `record_decision`, `update_progress`, `describe_tests`.
Hooks: SessionStart; PreToolUse (refuses a direct `Write`/`Edit` of `.md`/`.html` under `docs/`, and refuses everything
while you have paused Claude); PostToolUse (records files written, parses test output, hands over dashboard messages);
UserPromptSubmit; Stop (hands over messages, nudges once if the plan is stale, and in Listen mode waits for your next
message). All of this only runs where Lantern is set up and on.

- A publish needs `header.summary` (one sentence), a `reading_guide`, and a `body`; anything missing is rejected with
  every error listed. Files land under `docs/`; every version is also kept in `.lantern/revisions/` (a hidden git
  repo, or plain files if git is missing), so History, Diff and Restore work without project git.
- Comments are saved as pending the moment you write them; Send to Claude queues them as one to-do list for the
  session that published the file (or the most recently active live one if that session has ended).
  Approve and Restore message that session straight away. Restore never deletes: it republishes the old content
  as a new version and adds a revert task to the plan.
- HTML artifacts open in a sandboxed frame (scripts allowed, no network, no access to the dashboard).
- Dashboard messages reach Claude through the hooks (on its next step, or when it stops), so it doesn't need to call
  `check_inbox`; the tool is still there for comments and approvals if hooks are off. A broadcast ("All sessions")
  is delivered once per session.
- **Templates:** a kind with a template must be published with `template` + `data` (schema in `plugin/templates/<kind>/`);
  put an override in `.lantern/templates/<kind>/` (`schema.json`, `guidance.md`). Custom renderers (`render.html`)
  are not supported: overridden schemas render with a generic layout.
- **Pause** writes `.lantern/paused` and a PreToolUse hook denies every tool call until you resume.
- **Listen mode** keeps the Stop hook waiting (default 10 minutes, at most 14) for your next message, so Claude
  stays reachable after finishing. Claude Code limits consecutive Stop-hook blocks to 8, then lets it stop.
- **New session** starts a headless `claude -p "<your message>"` in the folder (configurable in `.lantern/lantern.json`:
  `claude_command`, `new_session_args`). It does not use the Agent SDK, to keep Lantern dependency-free.

## Decisions to confirm

These differ from, or settle open points in, the design doc:

1. `reading_guide` is required on every publish (design said optional in places).
2. The docs guard covers `.md` and `.html` under `docs/` only.
3. Pause is enforced by a PreToolUse deny (not PostToolUse), the only point where a tool call can be stopped.
4. "New session" uses `claude -p`, not the Agent SDK; there is no embedded terminal ("own the session" is not built).
5. The plan has 5 phases (Intent, Design, Contracts, Build, Test & ship), not 6.
6. A technology tag on the Overview needs the `stack_tag` field on `record_decision` (accepted decisions only).
7. Test results need parseable output (`go test -json`/`-v`, `pytest -v`, `jest --json`/verbose); Lantern never reruns tests.
8. The mockup's "Move" and "Edit categories" controls are omitted; categories come from `.lantern/lantern.json`.
9. Voice uses the browser's Web Speech API (Chrome sends audio to the browser vendor's service; Firefox lacks it).

## Tests

Everything runs locally: see [TESTING.md](TESTING.md) for how to test without touching any company system.

```sh
cd plugin
NPM_CONFIG_USERCONFIG=/dev/null node --test --test-concurrency=1 --test-timeout=60000 "test/*.test.js"   # or: npm test
node test/browser-e2e.js      # v0: two fake sessions + headless Chrome; screenshots/v0
node test/browser-e2e-v1.js   # v1: publish, comment, send, approve, history, restore; screenshots/v1
node test/browser-e2e-v2.js   # v2-v4: spec + sequence, ER, decisions, plan, tests, activity, command bar, pause; screenshots/v2-v4
node test/browser-e2e-hub.js  # the Lantern Hub: list, filters, start/stop, locate/forget, New Lantern, settings, tray; screenshots/hub
node test/fake-claude.js      # play the blocking-question scenario; you answer in the browser
```
