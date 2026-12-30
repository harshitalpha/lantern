# Testing Lantern without touching company systems

Short version: **nothing in the automated tests leaves your machine.** The daemon binds `127.0.0.1`, every test
uses a throwaway temp folder, "Claude" is a script (a fake client), and no test calls the network, an internal
registry, Apex, or any company service. Lantern has zero npm dependencies, so there is nothing to install either.

## 1. Automated tests (safe anywhere)

```sh
cd plugin
NPM_CONFIG_USERCONFIG=/dev/null node --test --test-concurrency=1 --test-timeout=60000 "test/*.test.js"
```

- `NPM_CONFIG_USERCONFIG=/dev/null` stops npm reading `~/.npmrc` (on a work laptop that file points at the internal
  registry and its auth token, and on this machine it breaks `npm`). Plain `node --test` doesn't need npm at all.
- Needs only Node 22.13+. 114+ tests cover the store, question and publish rules, the daemon API and WebSocket,
  review loop, templates, decisions, plan and tests, hooks, inbox routing, MCP over stdio, and the CLI.
- Each test starts its own daemon on a random local port in `os.tmpdir()` and shuts it down.

## 2. Browser end-to-end (local Chrome, fake Claude)

```sh
node test/browser-e2e.js && node test/browser-e2e-v1.js && node test/browser-e2e-v2.js && node test/browser-e2e-hub.js
```

Uses a locally installed Chrome/Chromium headlessly (set `CHROME_PATH` if it isn't found; the script says
`SKIPPED` rather than failing if there is none). It opens the dashboard at `http://localhost:<port>`, with a
temp profile, and plays two Claude sessions through the same internal API the real MCP server uses.
Screenshots go to `screenshots/`.

## 3. Click around yourself, still with a fake Claude

```sh
mkdir -p /tmp/lantern-try && cd /tmp/lantern-try
node /path/to/lentern/plugin/test/fake-claude.js     # prints a dashboard link; answer the question in your browser
```

Or run `node plugin/bin/lantern.js open` inside any scratch folder to get an empty dashboard and drive it with the
`curl` examples in the tests. Stop it with `lantern stop` (or `node plugin/bin/lantern.js stop`).

## 3b. Try the installer safely

```sh
node plugin/bin/lantern.js install --dry-run            # prints every step, changes nothing
node plugin/bin/lantern.js doctor                       # read-only health check
```
The installer tests use a fake `claude` and a temp home folder, so they never touch your real Claude Code setup.
A real `lantern install` changes your Claude Code settings (it adds a plugin): do that only where you mean to.

## 3c. The Lantern Hub

`node test/browser-e2e-hub.js` runs the hub against a temp `LANTERN_HOME` with fake "open terminal / notify" actions, so it
never writes to your real `~/.lantern`. To look at it yourself with a few throwaway projects:

```sh
export LANTERN_HOME=/tmp/lantern-hub-try          # keeps everything out of your real home folder
mkdir -p /tmp/demo/a /tmp/demo/b
node plugin/bin/lantern.js open /tmp/demo/a --no-browser
node plugin/bin/lantern.js open /tmp/demo/b --no-browser
node plugin/bin/lantern.js hub                    # prints and opens the hub link
```
Clean up: `node plugin/bin/lantern.js hub --stop; node plugin/bin/lantern.js stop /tmp/demo/a; node plugin/bin/lantern.js stop /tmp/demo/b`.

## 4. Real Claude Code (only when you want the real thing)

The above never starts a real Claude. A real run does call Anthropic's API through your Claude Code login, so:

- Do it on a **personal machine / personal account** if your company's policy says agent tools must go through
  approved channels. On an Uber machine, check the agent policy first (the testing plan notes Apex/Uber machines need
  a policy check); this repo's tests never need it.
- Use a scratch folder, not a real repo: `mkdir ~/lantern-sandbox && cd ~/lantern-sandbox && git init`.
- Try it for one session without installing anything:
  `claude --plugin-dir /path/to/lentern/plugin` and ask it: "Build a tiny invoice API. Ask me anything you need to
  through Lantern, and write a PRD first."
- Clean up with `lantern stop`, then delete the sandbox folder. `lantern install` is the only command that changes your
  Claude Code setup (it adds a plugin at user scope); skip it for trials.

## What is *not* covered

- Real Claude behaviour (does it follow the skill and call the tools at the right time?): only a real run shows that.
- Voice input: the Web Speech API needs a real microphone and Chrome; the command bar's text path is tested, and the
  voice path differs only in the `channel` flag and the message's wording (unit-tested).
- "New session" is tested with a fake `claude` script, never the real binary.
