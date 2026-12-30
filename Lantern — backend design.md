# Lantern — backend design

Dec 11, 2026 · @Harshit

## Before you build: instructions for Claude Code

Read this whole doc and the [Lantern dashboard mockup](https://claude.ai/artifact/EhUYcQ54cWK4MqsAU1C89v) first. The mockup's numbers, files and versions are sample data: nothing in the real build is hard-coded, every label comes from `lantern.db`.

**Step 1: verify these against the current Claude Code and Agent SDK docs before writing any code.** Several parts of the design depend on them. For each one, write down what you found. If one doesn't hold, stop, propose an alternative and ask before building the slice that depends on it.

- [ ] **PostToolUse hook:** can it add extra context that Claude sees on its next step? (Used to deliver dashboard messages mid-task.)
- [ ] **Stop hook:** can it block Claude from ending its turn and pass a reason that Claude acts on? What is the maximum hook timeout? (Used to deliver messages to an idle session and for listen mode.)
- [ ] **Blocking MCP tool call:** how long can a tool call stay open before Claude Code times it out, and can the timeout be set per server? (Decides whether `ask_user` holds the call or polls.)
- [ ] **User-level plugin:** can one plugin installed once register the MCP server, the hooks and the skill for every project? How does it interact with a project's own `.mcp.json` and `.claude/settings.json`?
- [ ] **Session identity:** does each hook and MCP call receive a session id, so messages can be routed to one session when several run in the same folder?
- [ ] **Agent SDK:** can the daemon start or resume a Claude Code session in a folder with a first prompt? (Used for New session.)

**Step 2: build one slice at a time**, in the order under "Open questions and build order" at the end of this doc. Finish and test each slice, and show it working in the dashboard, before starting the next.

## Overview and architecture

The plugin moves the conversation with Claude Code out of the terminal into a localhost dashboard. One local process serves both sides: MCP tools for Claude and an HTTP + WebSocket API for the browser. Questions, documents, decisions and progress all pass through it, so the dashboard always shows what Claude is doing and what it needs.

&#91;embedded content: architecture · 5 components\]

Claude never talks to the browser directly. It calls MCP tools; the server stores the result and pushes it to the browser. Messages going the other way wait in an inbox until a hook or a tool call hands them to Claude.

## Dashboard UI

The dashboard has seven sidebar screens plus a file viewer and an API spec view, all drawn in the [Lantern dashboard mockup](https://claude.ai/artifact/EhUYcQ54cWK4MqsAU1C89v). The top bar shows Lantern, the project folder, the live session status and the port.

| Screen | What the user sees | Backed by |
| --- | --- | --- |
| Overview | Project summary, phase progress, the blocking question card, artifact list, live activity, command bar with mic | `GET /api/project`, `/api/questions`, `/api/artifacts`, `/api/progress`, WebSocket, `POST /api/messages` |
| Questions | Blocking questions from every session, grouped by session; non-blocking ones Claude went ahead on, with Keep it / Change; recently answered | `GET /api/questions`, `POST /api/questions/{id}/answer` |
| Artifacts | Every published file grouped as docs, specs, decision records, HTML pages; each opens in the file viewer | `GET /api/artifacts` |
| Decisions | ADR list (accepted, provisional, superseded) and the selected record: context, decision, alternatives, consequences, who decided, where it came from | `GET /api/decisions` |
| Plan | What each session is doing now; a board with one column per phase, tasks marked done, in progress, in review, blocked, to do | `GET /api/progress`, `GET /api/sessions` |
| Tests | Pass, fail and skip totals, uncovered requirements, tests grouped by file with a plain-English line each; failures show the error and Claude's verdict | `GET /api/tests` |
| Activity | One timeline across all sessions, filterable by questions, artifacts, decisions, your messages, sessions | `GET /api/events` |
| File viewer | View, History, Source, Diff tabs; standard header; select any text to comment; Send to Claude (n); Approve vN; HTML files in a sandboxed frame | `GET /api/artifacts/{id}`, `/versions`, `/diff`, `POST /comments`, `/restore`, `/approve`, `POST /api/pages/{page}/send` |
| API spec view | APIs grouped by category with JSON input and output; each opens its sequence diagram in its own window with numbered, commentable steps and its own Send to Claude | `GET /api/artifacts/{id}`, `POST /comments`, `POST /api/pages/{page}/send` |

The layout is fixed and the body is free: every artifact opens with the same header and reading guide, a template like the API spec renders structured data, and anything else is Claude's own markdown or HTML.

## MCP tools exposed to Claude

Claude gets 11 tools, served by one local MCP server (stdio) that ships inside the plugin. Three of them do most of the work: `ask_user`, `publish_artifact` and `check_inbox`.

| Tool | What Claude uses it for | Key inputs | Returns |
| --- | --- | --- | --- |
| `get_project_context` | First call of every session: summary, phase, decisions, open questions, plan | none | summary, phase, last 10 decisions, open questions, plan items, preferences |
| `ask_user` | Any question for the user, never in the terminal; up to 4 per call | kind, title, body, options, recommended, blocking | the answer (blocking) or question ids (non-blocking; Claude proceeds with `recommended` and Lantern records a provisional decision) |
| `get_answers` | Collect answers to non-blocking questions, including Keep it / Change on defaults | question\_ids (optional) | answered questions since last call |
| `publish_artifact` | Every doc, spec, diagram or page meant for the user | path, kind, title, header, reading\_guide, template + data or body | artifact id, new version, viewer URL |
| `list_templates` | See which presets exist and their schemas | none | kind, description, JSON schema, example |
| `record_decision` | Save a decision as an ADR, or supersede one | title, decision, alternatives, rationale, source, supersedes | ADR number and path |
| `update_progress` | Create plan tasks under the six phases and move them as work happens | phase, items with status, session, current\_activity | ok |
| `check_inbox` | Pull messages, sent comment batches, approvals and rollbacks | none | queued items, marked delivered |
| `get_feedback` | Read comments and approval state on an artifact, with their anchors | artifact\_id | comments with quote or step anchors, status |
| `reply_comment` | Answer a comment in its thread | comment\_id, body, resolve | ok |
| `describe_tests` | Plain-English line per test, what it covers, uncovered requirements | tests, uncovered | ok |

### ask\_user

One tool covers four question shapes. A blocking call holds until the user answers in the browser; a non-blocking call returns at once and the answer is collected later.

```json
{
  "kind": "single_choice | multi_choice | yes_no | free_text",
  "title": "Which database should invoices live in?",
  "body": "Invoices need unique numbers per merchant and month-end reconciliation queries.",
  "options": [
    {"id": "pg", "label": "PostgreSQL", "detail": "Unique constraints, transactions, SQL for reconciliation"},
    {"id": "mysql", "label": "MySQL", "detail": "Same guarantees; pick if the team already runs it"}
  ],
  "recommended": "pg",
  "blocking": true,
  "context": {"artifact_path": "docs/design-doc.md", "section": "Storage"},
  "timeout_seconds": 900,
  "on_timeout": "use_recommended | keep_waiting | skip"
}
```

Returns `{"question_id", "status": "answered | timed_out", "answer": "pg", "note": "team already runs MySQL on infra", "decided_by": "user | claude"}`. A "Let Claude decide" click comes back as `decided_by: claude` with the recommended option.

### publish\_artifact

The header is required on every artifact; the body is either a template's structured data or free-form markdown/HTML. This is what keeps the layout fixed and the content flexible.

```json
{
  "path": "docs/api-spec.md",
  "kind": "prd | design_doc | lld | api_spec | adr | data_schema | free",
  "category": "engineering",
  "title": "API spec",
  "header": {
    "summary": "14 APIs grouped into Read, Write and Invoice operations.",
    "needs_input": ["Cursor or page pagination on ListInvoices?"],
    "changes": ["New group: Invoice ops", "Idempotency key on all Write APIs"]
  },
  "reading_guide": {
    "must_read": ["Invoice ops"],
    "skim": ["Write APIs"],
    "skip": ["Read APIs"]
  },
  "template": "api_spec",
  "data": {"groups": [{"name": "Invoice ops", "apis": [{"name": "SendInvoice", "method": "POST", "path": "/v1/invoices/{id}/send", "input": {}, "output": {}}]}]},
  "body": null,
  "body_format": "markdown | html"
}
```

Rules the server enforces: `header.summary` is one sentence; `template` + `data` or `body`, never neither; `data` is validated against the template's JSON schema and rejected with the schema errors if it doesn't fit. Every publish creates a new version and diffs it against the last one.

Every API in the `api_spec` template also carries a `sequence` block, which the template's schema requires and the dashboard draws as a sequence diagram in its own window (`/artifacts/api-spec/sequence/<ApiName>`, also openable in a new tab):

```json
"sequence": {
  "participants": ["Merchant app", "Invoice API", "Invoice service", "Postgres", "Kafka"],
  "steps": [
    {"from": 0, "to": 1, "label": "POST /v1/invoices/{id}/send", "kind": "call"},
    {"from": 3, "to": 2, "label": "status = FINALIZED", "kind": "return"},
    {"from": 2, "to": 2, "label": "If PAID: 409", "kind": "note"},
    {"from": 2, "to": 4, "label": "invoice.sent", "kind": "async"}
  ]
}
```

Because the diagram is generated from data rather than drawn, it changes whenever Claude changes the API, and a spec diff shows changed steps alongside changed fields.

### Built-in templates and categories

Lantern never guesses a document's type: Claude names the `kind` when it publishes. If that kind has a template, the body must match the template's schema or the publish is rejected with the errors. Every artifact also carries a `category`. A template supplies a default category; for free-form files Claude passes one. Categories are defined per project in `lantern.json`, each mapped to a folder under `docs/`, and the user can move a file from the dashboard.

| Template | Required sections | Default category |
| --- | --- | --- |
| `prd` | Problem, users, goals, non-goals, success metrics, scope, open questions | Product |
| `design_doc` (HLD) | Context, architecture, components, data flow, failure modes, alternatives | Engineering |
| `lld` | Packages and interfaces, key algorithms, transaction boundaries, error handling | Engineering |
| `api_spec` | Per API: name, method, path, input JSON, output JSON, errors, sequence | Engineering |
| `adr` | Context, decision, alternatives considered, consequences, status | Engineering |
| `data_schema` | Entities with fields, types, keys and indexes, plus relations; drawn as an ER diagram | Data |

```json
"categories": [
  {"id": "product", "name": "Product", "folder": "docs/product/"},
  {"id": "engineering", "name": "Engineering", "folder": "docs/engineering/"},
  {"id": "data", "name": "Data", "folder": "docs/data/"},
  {"id": "ops", "name": "Ops", "folder": "docs/ops/"}
]
```

### check\_inbox

No inputs. Returns `[{"id", "channel": "text | voice | comment", "body", "artifact_id", "anchor", "sent_at"}]` and marks them delivered. Hooks also push the same messages in automatically (see Steering), so this tool is the fallback, not the main path.

### reply\_comment

Input `{"comment_id", "body", "resolve": false}`. The reply lands under the user's comment in the file view, and `resolve: true` closes the thread once the change is published.

### Tests screen: where its data comes from

Pass and fail results don't depend on Claude reporting them. A PostToolUse hook watches Bash calls that run tests (`go test`, `pytest`, `jest`), reruns or reads them with JSON output (`go test -json`), and stores one row per test with status, duration, file and error output. Claude supplies only what a machine can't: a one-line plain-English description of what each test checks, and the requirement or decision it covers. It sends those through describe\_tests:

```json
{
  "tool": "describe_tests",
  "tests": [
    {"name": "TestNextNumber_ResetsEachFinancialYear", "file": "internal/invoice/numbering_test.go",
     "checks": "Numbering restarts at 0001 on 1 April, not on 1 January.",
     "covers": "ADR-009", "skip_reason": null}
  ],
  "uncovered": [{"requirement": "Reconciliation auto-matches payments", "source": "prd.md › Goals"}]
}
```

The skill tells Claude to call it after writing or changing tests, and to explain each failure as either "the code is wrong" (with a fix) or "this needs your decision" (with a question in the inbox). New tables: `test_cases` (name, file, checks, covers, written\_by\_session) and `test_runs` (test\_case\_id, status, duration\_ms, error, run\_at).

## Local API for the browser UI

The browser talks to the same process over REST for actions and one WebSocket for live updates. Everything binds to 127.0.0.1 only, with a random token in the URL Claude prints at session start, so other local apps can't drive the session.

| Method | Path | Does |
| --- | --- | --- |
| GET | `/api/project` | Summary, phase, stack tags, project folder |
| GET | `/api/sessions` | Every Claude session in this project, what each is doing, status |
| GET | `/api/questions?status=open` | Open questions from all sessions, blocking first, plus defaults Claude went ahead with |
| POST | `/api/questions/{id}/answer` | Body `{answer, note, let_claude_decide}`; unblocks a waiting `ask_user`, or keeps or changes a default |
| GET | `/api/artifacts` | List with kind, status and latest header |
| GET | `/api/artifacts/{id}?version=n` | One version: header, reading guide, rendered body, sequence data for API specs |
| GET | `/api/artifacts/{id}/versions` | Version history: who, when, summary, approved, restored\_from |
| GET | `/api/artifacts/{id}/diff?from=3&to=4` | Section-level diff, including changed sequence steps |
| POST | `/api/artifacts/{id}/comments` | Body `{anchor, body}`, anchor = quoted text, a sequence step or the whole frame; saved as pending |
| POST | `/api/pages/{page}/send` | Sends every pending comment on one page or window to Claude as one to-do list |
| POST | `/api/artifacts/{id}/approve` | Pins that version; later edits arrive as a draft |
| POST | `/api/artifacts/{id}/restore` | Body `{version, reason}`; republishes an old version as a new one and tells Claude |
| GET | `/api/decisions` | ADR list with status and links to questions and artifacts |
| GET | `/api/progress` | Phases, plan tasks, current activity per session |
| GET | `/api/tests` | Latest run per test, descriptions, uncovered requirements |
| GET | `/api/events?type=` | Activity timeline across sessions |
| POST | `/api/messages` | Body `{channel: text or voice, body`, target}; target = auto, a session id, all, or new; queued to that session's inbox |
| POST | `/api/session/pause` | Pause flag the hooks honour at the next tool boundary |
| WS | `/ws` | Server pushes the events below |

WebSocket events: `question.created`, `question.answered`, `artifact.published`, `comment.created`, `progress.updated`, `activity.logged`, `message.delivered`, `session.status` (active, waiting\_on\_user, idle, paused, ended).

Voice stays in the browser: the Web Speech API (or a local Whisper model later) turns speech into text, and the UI posts it to `/api/messages` with `channel: voice`. The backend never handles audio.

Comments are saved and sent in two separate steps. `POST /api/artifacts/{id}/comments` writes the comment to `lantern.db` at once with status `pending`, so closing a window or restarting Lantern loses nothing. Every page and window has its own Send to Claude button, which calls `POST /api/pages/{page}/send`, where `{page}` is the file view, the API spec, or one sequence window such as `api-spec/sequence/SendInvoice`. That moves every pending comment on that page to `sent` and queues them to Claude's inbox as one to-do list.

With several Claude sessions in one project, every message from the command bar has a target. A To button next to the bar lists the sessions with what each is doing, plus All sessions and New session. On Auto, Lantern picks the session from what the user is looking at:

1. a file open in the viewer: the session that published it
2. a question: the session that asked it
3. otherwise: the session that was active most recently

Each message is stored with `target_session_id` (or `broadcast` for All sessions), and each session's hooks and `check_inbox` only deliver messages meant for it. New session starts a Claude session in the project through the Agent SDK with the message as its first prompt. Comment batches, approvals and rollbacks go to the session that published the file.

Rolling back never deletes a version. `POST /api/artifacts/{id}/restore` with `{version, reason}` copies that version's content from `.lantern/revisions/` and publishes it as a new version, marked `restored_from`. It then sends Claude one inbox message, without waiting for Send to Claude, containing three things:

- the changes being undone, labelled "do not reintroduce"
- your reason
- a task to revert any code written for the newer versions, worked out from the files sessions touched while those versions were current

The revert task also appears on the Plan board.

## Data model

Lantern keeps each project's local state in a `.lantern/` folder at the project root. Lantern creates it on first use (see Installing Lantern below), and `lantern open` starts the project's Lantern daemon (or reuses the running one) and opens the dashboard. Artifacts stay as plain files in `docs/`, so they get reviewed like code; `.lantern/` holds everything else.

```text
my-project/
├── .lantern/
│   ├── lantern.json          config: project name, id, preferred port, test command,
│   │                         listen mode on/off, templates on, categories
│   ├── lantern.db            SQLite: every table below
│   ├── lantern.db-wal, -shm  SQLite's own write-ahead files
│   ├── daemon.lock           pid, port and start time of the running daemon, so there is
│   │                         one per folder and `lantern open` can find it
│   ├── token                 secret the browser URL needs, so other local apps can't
│   │                         drive your sessions
│   ├── sessions/
│   │   └── <session-id>.json one per Claude Code session: terminal, joined at,
│   │                         last heartbeat, status
│   ├── revisions/            hidden git repo snapshotting every published artifact,
│   │                         so history and diffs work even without project git
│   ├── templates/            project overrides: <kind>/schema.json, render.html, guidance.md
│   ├── cache/rendered/       HTML rendered from template data, rebuilt any time
│   └── logs/daemon.log
├── docs/                     artifacts, one folder per category: product/, engineering/, data/, ops/
├── .mcp.json                 registers Lantern's MCP tools for every session here
└── .claude/settings.json     Lantern's hooks: session start, inbox, docs guard, test results
```

Commit `.lantern/lantern.json` and `.lantern/templates/` so teammates get the same setup; git-ignore the rest of `.lantern/`.

### Installing Lantern

Lantern is installed once per machine, not once per project. It ships as a Claude Code plugin that bundles the MCP server, the hooks and the skill, so it applies to every Claude Code session on the laptop.

1. **Install once:** `lantern install` adds the plugin at user level (MCP server and hooks in `~/.claude/`), and puts the `lantern` command on the PATH.
2. **Lazy setup per project:** in any folder, the SessionStart hook looks for `.lantern/`. If it isn't there, nothing is created yet, so folders where you only ask a quick question stay clean. Lantern creates `.lantern/` the first time Claude calls `publish_artifact`, a blocking `ask_user` or `update_progress`, or when you run `lantern open`.
3. **Opt out:** `lantern off` in a folder writes a one-line `.lantern-off` marker; sessions there run as plain Claude Code. `lantern on` removes it.
4. **Share with a team (optional):** `lantern init --commit` also writes `.mcp.json`, the hooks in `.claude/settings.json` and the Lantern block in CLAUDE.md into the repo, so a teammate who clones it gets Lantern even without installing it globally.

When both a global install and a committed project setup exist, the project setup wins, and the global hooks skip that folder so nothing runs twice.

| Table | Columns | Notes |
| --- | --- | --- |
| `project` | id, name, root\_path, summary, phase, stack\_json, preferences\_json | one row per project; derived automatically, plus overrides\_json for the user's edits |
| `sessions` | id, claude\_session\_id, terminal, status, current\_activity, started\_at, last\_seen\_at | status: active, waiting\_on\_user, idle, paused, ended |
| `questions` | id, session\_id, kind, title, body, options\_json, recommended, blocking, status, answer\_json, note, decided\_by, artifact\_id, created\_at, answered\_at | status: open, answered, assumed (Claude went ahead with its default), timed\_out, withdrawn |
| `artifacts` | id, path, kind, title, template, current\_version, approved\_version, status | status: draft, needs\_review, sent\_to\_claude, approved |
| `artifact_versions` | id, artifact\_id, version, header\_json, reading\_guide\_json, data\_json, body\_hash, revision\_ref, restored\_from, session\_id, summary, created\_at | content lives in the file; `revision_ref` points into `.lantern/revisions/`; `data_json` holds template data such as API sequences |
| `comments` | id, artifact\_id, version, page, anchor\_json, body, author, parent\_id, status, created\_at, sent\_at | anchor: quoted text, sequence step or frame; status: pending, sent, resolved |
| `decisions` | id, number, title, decision, alternatives\_json, rationale, consequences, source, question\_id, status, superseded\_by | status: accepted, provisional, superseded; mirrors `docs/adr/` |
| `messages` | id, target\_session\_id, broadcast, channel, body, artifact\_id, status, created\_at, delivered\_at | the inbox: typed or voice messages, sent comment batches, approvals, rollbacks |
| `progress_items` | id, phase, title, status, session\_id, artifact\_id, position, updated\_at | phases: intent, design, contracts, build, test\_ship |
| `test_cases` | id, name, file, checks, covers, skip\_reason, written\_by\_session | descriptions come from `describe_tests` |
| `test_runs` | id, test\_case\_id, status, duration\_ms, error, run\_at | filled by the test hook from real runs |
| `events` | id, session\_id, type, payload\_json, created\_at | feeds the Activity screen |

### How the project row stays current

No tool writes the `project` row directly. Lantern fills it from data it already has, so it cannot drift from the documents and Claude has nothing extra to remember.

| Field | Comes from | Updated when |
| --- | --- | --- |
| `summary` | The PRD's one-line `header.summary` | A PRD version is published or approved |
| `phase` | The earliest of the six phases that still has unfinished plan tasks | A plan task changes status |
| `stack_json` | Accepted decisions that name a technology, such as the database ADR | A decision is accepted or superseded |

The user can edit any of the three on the Overview screen (`PATCH /api/project`). An edit is stored in `overrides_json` and wins over the derived value until the user clears it. `get_project_context` returns the value shown on the dashboard, override included.

Templates are not in the database. Each one ships with the plugin as a folder: `schema.json` (validates `data`), `render.html` (turns `data` into the body) and `guidance.md` (what Claude should put in it). A project can override or add templates in `.lantern/templates/`.

## Steering Claude

Claude is steered at four layers, from soft to hard: tool descriptions, a skill, context injected by hooks, and hooks that block the wrong path. Soft layers alone won't hold over a long session, so the two most important rules (ask in the browser, publish through the tool) are also enforced by hooks.

| Layer | What it carries | Strength |
| --- | --- | --- |
| Tool descriptions | When to call each tool, what a good call looks like | Read on every turn |
| Skill (`SKILL.md`) | The working rules below, loaded when the plugin is active | Read once per session |
| SessionStart hook | Starts the server, injects project context and the URL | Fresh every session |
| PostToolUse / Stop hooks | Inject inbox messages; refuse to stop while blocking questions or unread messages exist | Automatic |
| PreToolUse hook | Denies a direct `Write` to `docs/**`, with "use publish\_artifact" as the reason | Hard |

### Skill text

```markdown
---
name: lantern
description: Use in any project with a .lantern folder. Routes questions,
  documents, plan, tests and progress through the user's Lantern dashboard.
---

The user follows your work in the Lantern dashboard, not the terminal.

1. Start every session with get_project_context. Respect recorded decisions;
   don't reopen accepted ones unless the user does.
2. Never ask the user a question in terminal text. Use ask_user.
   - Blocking: only when you cannot continue without the answer and a wrong
     guess is costly (schema, public API shape, storage, auth, anything
     irreversible).
   - Non-blocking: anything you can proceed on with a default. Proceed with
     your recommended option; Lantern records it as a provisional decision.
   - Always give options, mark one recommended, one-line reason each.
   - Up to 4 related questions per call; never more than 3 open non-blocking.
3. Every document, spec, diagram or page meant for the user goes through
   publish_artifact. Check list_templates first; use a template when one fits,
   free-form otherwise.
   - header.summary: one sentence a busy engineer can stop at.
   - header.needs_input: only real open questions, each also asked via ask_user.
   - header.changes: what differs from the last version, max 5 lines.
   - reading_guide: be honest about what is safe to skip.
   - api_spec: every API needs input, output and a sequence block.
4. After any answer that settles a choice, call record_decision.
5. Plan: at the start of a feature, break it into tasks under intent, design,
   contracts, build, test_ship with update_progress. Move a task to
   in_progress when you start it and done when you finish it.
6. Tests: after writing or changing tests, call describe_tests with one
   plain-English line per test and the requirement it covers. When a test
   fails, say whether the code is wrong (and fix it) or the test needs the
   user's decision (and ask it).
7. Items marked [lantern inbox] come from the dashboard. Treat them exactly
   like a message typed in the terminal:
   - a comment batch: address every comment, reply_comment on each, then
     republish once.
   - an approval: don't edit that version; new edits start a new draft.
   - a rollback: never reintroduce the changes it lists, and do the revert
     task for any code written for the rolled-back version.
```

### Hooks

| Hook | Runs | Does |
| --- | --- | --- |
| SessionStart | session opens | Starts the Lantern daemon if not running, registers the session, prints the URL, adds project summary, open questions and plan as context |
| UserPromptSubmit | user types in terminal | Logs the prompt to the activity feed so the dashboard stays complete |
| PostToolUse | after every tool call | Drains the inbox into context; records test results when the call ran tests; honours the pause flag |
| PreToolUse (Write, Edit on `docs/**`) | before writing docs | Denies with reason "publish through publish\_artifact so the user sees it" |
| Stop | Claude tries to end its turn | If the inbox has items, blocks the stop and hands them over. If files changed but the plan didn't, reminds Claude to call update\_progress. In listen mode, waits up to N minutes for a dashboard message |

The Stop hook in listen mode is what lets a message typed in the browser reach an idle session: the session stays in a waiting turn instead of returning to the terminal prompt.

## Key flows

### Session start

1. User runs `claude` in the project folder; the plugin's SessionStart hook starts the server on port 5000 (or the next free one) and prints `http://localhost:5000/?t=<token>`.
2. The hook injects the project summary, recorded decisions and open questions as context.
3. Claude calls `get_project_context` and `update_progress`; the dashboard shows "Claude session live".

### Claude asks a blocking question

1. Claude hits the storage choice and calls `ask_user` with `blocking: true`.
2. The server stores the question, pushes `question.created` over the WebSocket and holds the tool call open. Session status becomes waiting\_on\_user.
3. The user picks PostgreSQL in the browser and adds a note; `POST /api/questions/{id}/answer` resolves the held call.
4. Claude gets the answer, calls `record_decision` (ADR-013) and carries on with the design doc.

### User sends a message from the browser

1. User types or speaks "group invoice APIs separately"; it lands in `messages` as queued.
2. If Claude is mid-task, the next PostToolUse hook hands it over as context. If Claude is finishing its turn, the Stop hook blocks the stop and hands it over. If Claude is idle and listen mode is on, the waiting Stop hook returns it.
3. The message is marked delivered and the dashboard shows it in Live activity.

### Artifact review loop

1. Claude calls `publish_artifact` for `docs/api-spec.md` with template `api_spec`; the server validates `data`, including each API's sequence, renders it, writes the file and stores version 4 with a diff.
2. The dashboard shows a "Needs review" card with the header and reading guide.
3. The user selects text or clicks sequence steps and comments; each comment is saved as pending at once.
4. Send to Claude on that page sends every pending comment as one to-do list; Claude reads it, replies in threads, republishes as version 5, and the header lists the fixes.
5. The user approves version 5, or restores an older version from History, which republishes it and tells Claude what was undone.

## Open questions and build order

Build the question inbox first: it is the smallest piece that proves the loop between browser and session works.

1. **v0, question loop:** Lantern daemon (MCP + HTTP in one process), global install with lazy `.lantern/` setup, `lantern open`, `ask_user` (blocking only), `get_project_context`, a dashboard with the Overview and Questions screens.
2. **v1, artifacts and review:** `publish_artifact` with the required header, file viewer with View and History, select-to-comment with pending comments and per-page Send to Claude, Approve, Restore, the `docs/**` guard. Revisions repo in `.lantern/revisions/`.
3. **v2, templates and sequences:** `api_spec`, `design_doc`, `adr` presets, sequence diagrams per API with step comments, `record_decision`, Decisions screen.
4. **v3, plan, tests, activity:** `update_progress` and the Plan board, test hook plus `describe_tests` and the Tests screen, Activity timeline, multiple sessions per project.
5. **v4, inbox and voice:** browser command bar, PostToolUse and Stop inbox hooks, listen mode, Web Speech input.
6. **Later, own the session:** launch Claude through the Agent SDK from the dashboard, so browser input goes straight into the session with no hooks.

Open questions:

- [ ] How long can a blocking MCP tool call stay open before Claude Code times it out, and is the timeout configurable per server? Decides whether `ask_user` holds the call or polls.
- [ ] Exact hook behaviour to verify against current Claude Code docs: additional context from PostToolUse, blocking a stop with a reason, max hook timeout for listen mode.
- [ ] Two Claude sessions in the same folder: one shared server, or refuse the second?
- [ ] Should approved artifacts be committed automatically, or left for the user's normal PR flow?
- [ ] How strict is the header check: reject a publish with no reading guide, or fill a default?
- [ ] Confirm a user-level plugin can register both the MCP server and the hooks for every project, and how it interacts with a project's own `.mcp.json`.
