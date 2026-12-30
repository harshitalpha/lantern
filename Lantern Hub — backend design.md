# Lantern Hub — backend design

30 Dec 2026 · @Harshit

Lantern Hub is a small desktop app that lists every Lantern project on the machine, shows which ones are running and what needs attention, and starts Lantern in any folder. It sits on top of the existing design rather than replacing it: each project still has its own daemon, port and dashboard, and the hub only finds them, summarises them and starts or stops them.

## Overview

- **One window for every project:** name, folder, running or stopped, number of sessions, blocking questions, files waiting for review, failing tests, last activity.
- **Start anywhere:** pick an existing folder, or create a new one, and start Lantern there, optionally opening Claude Code in it with a first instruction.
- **Tray icon:** a badge with the total blocking questions across all projects, and a notification when a session starts waiting on you.
- **Nothing depends on the hub:** projects, daemons and the `lantern` CLI work exactly as before without it. Quitting the hub never stops a daemon.

The screens are drawn in the [Lantern Hub design](https://claude.ai/artifact/JzLbUrQw2PTnoaKTygT3Fp): the project list, the Start Lantern flow and the menu bar tray. This doc builds on the [Lantern backend design](https://claude.ai/artifact/2VMb3uwTN6kiMpBBYdojAs) and the [installer spec](https://claude.ai/artifact/U8MF9QJgR3CypkdhxWvjUj).

## What “daemon” means here

The daemon is not a new component. It is the Lantern server you already have: the one process per project that owns `lantern.db`, serves the dashboard on its localhost port, and answers the MCP tool calls. This doc calls it a daemon because, for the hub to work, it must run in the background on its own, independent of any one Claude session or terminal.

### Check which shape your build has

Open two Claude Code sessions in the same project folder, then look at the ports.

- **One server, one port, both sessions show up in the same dashboard:** the server already runs as its own process. Skip to the changes list.
- **Two servers, or the dashboard dies when you close the session that started it:** the HTTP server lives inside the MCP process that Claude Code starts for each session. Split it first, as below.

### Split the server from the MCP process (only if needed)

Claude Code starts one MCP process per session over stdio, so it cannot be the long-lived owner of a project. Split it into two parts:

| Part | Runs | Does |
| --- | --- | --- |
| Daemon | One per project, in the background, until stopped | Owns `lantern.db` and `.lantern/revisions/`, serves the dashboard, HTTP API and WebSocket, keeps `daemon.lock` |
| MCP shim | One per Claude session, started by Claude Code over stdio | Forwards each tool call to the daemon’s local API with the session’s id. If no daemon is running for the project, starts one first, then waits for its run file |

The shim holds no state, so a crashed or closed session never takes the dashboard or data with it, and every session in the project talks to the same daemon.

### Changes to the existing Lantern

- [ ] **Run in the background:** `lantern open` starts the daemon detached and returns; the daemon keeps running after the terminal closes, until `lantern stop`, the hub’s Stop, or a reboot.
- [ ] **Project id:** add a random `project_id` to `lantern.json` the first time `.lantern/` is created; never change it.
- [ ] **Registry entry:** when `.lantern/` is created, and on every daemon start, write `~/.lantern/registry/<project_id>.json` (name, root path, repo root, project name, last opened).
- [ ] **Run file and heartbeat:** on start write `~/.lantern/run/<project_id>.json` (pid, port, token, started\_at, version) with mode 600; update `heartbeat_at` every 10 s; delete it on clean stop.
- [ ] **Three endpoints:** `GET /api/health`, `GET /api/summary`, `POST /api/daemon/shutdown`, as described below.
- [ ] **CLI:** `lantern open --no-browser`, `lantern init <folder> --name <name>`, `lantern stop [<folder>]`, `lantern list [--json]`.
- [ ] **Port:** keep picking the next free port from 5000, and always write the chosen one to the run file; nothing should assume 5000.

Nothing else changes: the dashboard, MCP tools, hooks, `lantern.db` tables and `docs/` files stay as they are. All of this can be built and tested with `lantern list` and a browser before the hub exists.

## Architecture

*Diagram: The hub only reads the registry and talks to each project daemon (hub architecture · hub, three daemons, registry)*

+ Lantern Hub (highlighted) · Tauri app + tray icon · Lists every project · Starts and stops daemons
+ invoice-service
  + :5000 · 2 sessions
  + 3 questions waiting
+ merchant-portal
  + :5001 · 1 session
  + Idle
+ payments-lib (dashed) · stopped · last active yesterday
+ \~/.lantern · registry/: every project · run/: running daemons · hub.json: settings
+ Lantern Hub ⇢ \~/.lantern: watches for changes
+ Lantern Hub → invoice-service: API
+ Lantern Hub → merchant-portal
+ Lantern Hub → payments-lib
+ invoice-service → \~/.lantern: writes
+ merchant-portal → \~/.lantern
+ payments-lib → \~/.lantern

Each daemon writes its own entries in `~/.lantern`; the hub watches that folder to know what exists and what runs, then talks to each running daemon over its local API for counts, live events and start or stop.

## Machine registry

The hub never scans the disk. Every Lantern project announces itself in a registry folder under the user’s home, and the hub watches that folder. One small file per project means no shared file to lock, and a crash can corrupt at most one entry.

```text
~/.lantern/
├── registry/
│   └── <project-id>.json     one per known project, kept while it exists
├── run/
│   └── <project-id>.json     one per running daemon, removed when it stops
├── hub.json                  hub settings
└── logs/hub.log
```

| File | Written by | When | Fields |
| --- | --- | --- | --- |
| `registry/<id>.json` | The `lantern` CLI or daemon | When a project’s `.lantern/` is first created, and updated on each daemon start | id, name, root path, repo root, project name inside a monorepo, created\_at, last\_opened\_at, pinned |
| `run/<id>.json` | The daemon | On start; heartbeat every 10 s; deleted on clean stop | pid, port, token, started\_at, heartbeat\_at, version |

The project id is a random id stored in the project’s `lantern.json`, so it survives renaming or moving the folder; if a folder moves, the next daemon start updates the registry entry’s path. A run file counts as stale when its pid no longer exists or its heartbeat is older than 30 s; the hub treats that project as stopped and deletes the file. Both files are readable only by the user (mode 600), because the run file holds the daemon’s token.

## The hub app

Build it with Tauri: a Rust core plus a web UI, which keeps the download small and lets the hub reuse the dashboard’s styles and components. Electron would also work, at a much larger size.

| Part | Job |
| --- | --- |
| Rust core | Watches `~/.lantern/registry/` and `run/` for changes; checks pids and heartbeats; calls each running daemon’s summary endpoint; runs CLI commands to start and stop daemons; owns the tray icon and notifications |
| Web UI | The project list, project detail, New Lantern flow and settings. Talks only to the Rust core, never to daemons directly |
| Tray | Badge with the total blocking questions; menu listing projects that need you, each opening its dashboard; Open Hub; New Lantern; Quit |

**Live updates.** The core keeps one WebSocket open to each running daemon, the same `/ws` the dashboard uses, and recomputes that project’s counts on each event. Stopped projects show their last known counts, greyed out.

**Notifications.** One system notification when a session asks a blocking question, a review is sent back by Claude, or a test run starts failing. Each opens the right dashboard page. Users can turn each kind off per project.

**Settings** (`~/.lantern/hub.json`): launch at login, notification kinds, default parent folder for new projects, terminal app (Terminal, iTerm, Windows Terminal, or system default), editor (VS Code, Cursor, JetBrains), and whether dashboards open in the hub window or the browser.

## Actions

The hub does every action through the `lantern` CLI or the daemon’s own API, so the CLI stays the single source of behaviour.

| Action | What happens |
| --- | --- |
| Open dashboard | Reads the token from the run file and opens `http://localhost:<port>/?t=<token>` in the hub window or the browser, per settings. Starts the daemon first if it’s stopped. |
| Start | Runs `lantern open --no-browser <root>`; the daemon writes its run file, and the hub sees it within a second. |
| Stop | Calls `POST /api/daemon/shutdown`. Asks first if a session is mid-task or a blocking question is open. |
| Open in terminal | Opens the chosen terminal app in the project root, running `claude`. |
| Open in editor / Reveal folder | Opens the root in the chosen editor, or in Finder or Explorer. |
| Forget | Removes the registry entry only. The folder and its `.lantern/` are untouched, and the project comes back if Lantern is started there again. |

### New Lantern in an existing folder

1. The user picks a folder with the system folder picker.
2. The hub checks it: inside a git repo or not, whether `.lantern/` already exists (then it just registers and opens it), whether Lantern is turned off there.
3. The user names the project (default: the folder name) and optionally types what they want to build.
4. The hub runs `lantern init <folder> --name <name>`, which creates `.lantern/` and the registry entry, then starts the daemon.
5. If the user typed a first instruction, the hub starts Claude Code in that folder with it: in their terminal app, or headless through the Agent SDK if they chose “Run in background”. The dashboard opens on the Questions screen, where Claude’s first questions arrive.

### Create a new folder

The same flow with one extra first step: parent folder (default from settings), folder name, and whether to run `git init`. The hub creates the folder, then continues from step 3.

## What the daemon and CLI add

The hub needs three new daemon endpoints, all under the same token as the dashboard, plus a few CLI flags.

| Endpoint | Returns or does |
| --- | --- |
| `GET /api/health` | `{ok, version, project_id}`, used to confirm a run file points at the right daemon |
| `GET /api/summary` | `{name, phase, sessions: [{id, status, activity}], blocking_questions, pending_reviews, failing_tests, last_activity_at}`, one call per project for the hub’s list |
| `POST /api/daemon/shutdown` | Stops the daemon cleanly: closes sockets, deletes its run file, exits. Body `{force}` skips the “session is busy” check |

| CLI change | Why |
| --- | --- |
| `lantern open --no-browser` | Start the daemon without opening a browser tab |
| `lantern init <folder> --name <name>` | Create `.lantern/` and the registry entry in a given folder, from the hub |
| `lantern stop [<folder>]` | Same as the shutdown endpoint, for scripts |
| `lantern list [--json]` | Print every registered project and whether it’s running; the hub’s fallback when it can’t read the folder directly |
| Every daemon start | Writes or updates `registry/<id>.json`, writes `run/<id>.json`, starts the heartbeat |

The hub keeps no database of its own. Everything it shows comes from the registry, the run files and the daemons, so deleting the hub loses nothing.

## Security

- Daemons and the hub listen on `127.0.0.1` only; the hub opens no port of its own.
- Tokens live only in run files that other users can’t read; the hub never writes them anywhere else or shows them.
- The hub never deletes a folder, a `.lantern/` or a file in `docs/`. Forget and Stop are the only destructive-looking actions, and neither removes data.

## Edge cases

| Case | What the hub does |
| --- | --- |
| Daemon crashed | Stale run file (dead pid or old heartbeat): shown as stopped, file removed, Start offered |
| Folder moved or deleted | Registry entry shown as “Folder not found” with Locate and Forget |
| Port taken | The daemon picks the next free port and writes it to its run file; the hub always reads the port from there |
| Same project started twice | The project’s `daemon.lock` already prevents a second daemon; the hub reuses the running one |
| External drive unplugged | Same as a missing folder, without offering Forget automatically |
| Hub not running | Nothing changes: daemons, dashboards, CLI and notifications from the dashboard keep working |
| Monorepo with several projects | One registry entry per project, with the same repo root; the list groups them under the repo |

## Build order

1. **Daemon changes** from “Changes to the existing Lantern” above, including the server split if your build needs it. Testable with no hub at all.
2. **Read-only hub:** project list with live counts, Open dashboard.
3. **Start, Stop, Forget**, Open in terminal and editor.
4. **New Lantern** in an existing folder, then Create a new folder, with the first instruction.
5. **Tray badge and notifications.**
6. **Launch at login**, Windows and Linux builds, auto-update of the hub.

## Open questions

- [ ] Should dashboards open inside the hub window (tabs per project) or always in the browser? The mockup shows both as a setting.
- [ ] Starting Claude for a first instruction: always in the user’s terminal, or allow headless Agent SDK runs from the hub?
- [ ] Should the hub ship inside the same installer as the plugin (`install.sh --with-hub`), or as a separate download?
