# Lantern — testing plan

Dec 11, 2026 · @Harshit

Most of Lantern can be tested with no Claude at all: the daemon, the API, the dashboard, the hooks and the MCP tools are ordinary code. Only the last step, a real Claude Code session driving Lantern, needs a model. So test everything else wherever you build, and do the real end-to-end runs either through Apex agent (if it qualifies, see below) or on a personal machine.

## Where to test

| What | Uber machine | Personal machine |
| --- | --- | --- |
| Daemon, HTTP API, `lantern.db` | Yes | Yes |
| Dashboard UI with seeded data | Yes | Yes |
| Hooks, fed sample JSON | Yes | Yes |
| MCP tools, called directly | Yes | Yes |
| Full loop with the fake Claude client | Yes | Yes |
| Real Claude Code session | Only if Apex agent passes the checks below | Yes |
| Several sessions in one project | Only if Apex agent passes the checks below | Yes |

Lantern is a personal side project. Check Uber's policy on building and running personal projects on a work machine before you put it there; if in doubt, keep development and all testing on a personal machine.

## Test layers

Build and test bottom up. Each layer only starts once the one below passes, so a failure in the real Claude run points at Claude's behaviour, not at Lantern's plumbing.

| Layer | Needs Claude? | How to test it |
| --- | --- | --- |
| 1. Store and daemon | No | Unit tests on `lantern.db`: versions, restore, pending and sent comments, message routing by session. Start the daemon in a temp folder and check `.lantern/` is created only on first use. |
| 2. HTTP API and WebSocket | No | API tests with a test client: every endpoint in the backend doc, plus WebSocket events arriving when rows change. |
| 3. Dashboard | No | Seed `lantern.db` with the mockup's sample data, open the page, click through every screen. Compare against the mockup artboards. |
| 4. Hooks | No | Hooks are scripts that read JSON on stdin. Pipe in recorded sample payloads (session start, after a tool call, stop) and check the JSON they print and the rows they write. |
| 5. MCP tools | No | Call each tool directly with an MCP client (the MCP Inspector, or a short script), including a blocking `ask_user` that you answer in the dashboard. |
| 6. Full loop | No | Run the fake Claude client below: it plays a whole session through the real MCP server and hooks. |
| 7. Real Claude | Yes | A real Claude Code session in a sample project, through Apex agent or on a personal machine. Checks that the skill and tool descriptions actually steer Claude. |

Keep a tiny sample project (for example a two-endpoint Go service) as the test fixture, so every run starts from the same files.

## Fake Claude: the full loop with no model

The fake client stands in for Claude Code. It reads a scenario file and plays it step by step against the real Lantern: it calls the MCP tools, fires the hooks with the same JSON Claude Code would send, and waits where Claude would wait. You do your part in the browser as usual. This exercises everything except Claude's own judgement, and it runs anywhere.

```yaml
# scenarios/blocking-question.yaml
session: A
steps:
  - hook: SessionStart
  - call: get_project_context
  - call: ask_user
    args: {kind: single_choice, title: "Which database?", options: [pg, mysql], recommended: pg, blocking: true}
    expect: {answered_by: user}        # waits until you answer in the dashboard
  - call: record_decision
    args: {title: "Use PostgreSQL", source: user_answer}
  - hook: Stop
    expect: {decision: allow}          # inbox is empty, so the stop goes through
```

Write one scenario per feature:

- `blocking-question`: ask, answer in the browser, decision recorded
- `publish-and-review`: publish an API spec, comment in the dashboard, Send to Claude, then the next `check_inbox` returns the batch
- `rollback`: publish v3 and v4, restore v3, then the inbox holds the undo list and the revert task
- `two-sessions`: sessions A and B run side by side; a message sent To Session B reaches only B
- `idle-delivery`: session goes idle, you type in the command bar, the Stop hook returns your message
- `tests`: run the sample project's tests, the hook records results, `describe_tests` fills the descriptions

The same scenarios become the regression suite: run them after every change.

## Running real Claude through Apex agent

Apex agent runs Claude Code with its own set of plugins already loaded. Whether you can add Lantern to it is not known yet, so try the options below in order and stop at the first one that works. Each one needs less from Apex than the one before.

1. **Install Lantern as a plugin.** If Apex lets you add your own plugins, install Lantern the normal way and everything can be tested.
2. **Project-level setup only.** If plugins are locked but Claude Code still reads a project's own `.mcp.json` and `.claude/settings.json`, put Lantern's MCP server and hooks in the sample project's folder (`lantern init --commit`). Everything can still be tested.
3. **MCP server only, no hooks.** If project MCP works but hooks don't, the tools still work: questions, publishing, decisions, plan and comments. Messages from the dashboard only reach Claude when it calls `check_inbox`, so tell it to call that after each step. The idle-session and docs-guard tests are skipped.
4. **Nothing can be added.** Use the fake Claude client for the full loop, and run real-Claude tests on a personal machine.

Find out before you start:

- [ ] Can you add your own plugin to Apex agent, or does it only load an approved list?
- [ ] Does Apex's Claude Code read a project's `.mcp.json` and `.claude/settings.json`?
- [ ] Can a tool started by Claude Code inside Apex open a local port, and can your browser reach `localhost` on it?
- [ ] Do Apex's existing plugins use hooks (SessionStart, PostToolUse, Stop) that could clash with Lantern's? Lantern's hooks must pass through anything they don't own.
- [ ] Do any loaded plugins have MCP tools with the same names as Lantern's? If so, prefix Lantern's (`lantern_ask_user`).
- [ ] Is running a personal side project through Apex allowed? Check with whoever owns it.

## End-to-end checks per build slice

Run each slice's checks with the fake client first, then with real Claude. A slice is done only when both pass. The slices match the build order in the [backend doc](https://claude.ai/artifact/2VMb3uwTN6kiMpBBYdojAs).

**v0, question loop**

- [ ] Starting Claude in an empty folder creates no `.lantern/`; the first blocking question creates it.
- [ ] `lantern open` starts the daemon once; a second run reuses it and opens the same port.
- [ ] A blocking `ask_user` appears in the dashboard within a second; answering it unblocks Claude with your answer and note.
- [ ] Claude never asks a question in the terminal (real Claude only).

**v1, artifacts and review**

- [ ] A publish without the header is rejected with a clear error; a direct write to `docs/` is blocked by the hook.
- [ ] Selecting text and saving a comment survives a page reload and a daemon restart.
- [ ] Send to Claude delivers only that page's pending comments, as one batch.
- [ ] Restore v3 creates v5, keeps v4 in history, and Claude does not bring back the rejected change.

**v2, templates and sequences**

- [ ] An API spec missing a sequence block is rejected; a valid one renders its diagrams.
- [ ] A comment on a sequence step leads to a changed step in the next version and shows in Diff.

**v3, plan, tests, activity**

- [ ] Claude creates plan tasks at the start and moves them as it works; the Stop hook reminds it if it forgets.
- [ ] A failing test shows in the Tests screen from the real run, even if Claude says it passed.

**v4, inbox, voice, sessions**

- [ ] A message typed while Claude is mid-task reaches it at its next step.
- [ ] A message typed while Claude is idle is delivered by the Stop hook.
- [ ] With two sessions open, a message To Session B reaches only B; All sessions reaches both.
- [ ] A spoken message arrives as text in the inbox.
