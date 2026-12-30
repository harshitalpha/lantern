# Lantern — installer spec

30 Dec 2026 · @Harshit

Lantern installs with one command per scope. Claude Code’s plugin system already supports the three scopes we need, so the installer is a thin wrapper around `claude plugin install`: it adds Lantern’s marketplace, installs the plugin at the chosen scope, puts the `lantern` command on the PATH and runs a health check. This spec is for Claude Code to build that installer.

## Install scopes

| Scope | Who gets Lantern | Where Claude Code records it | Use it for |
| --- | --- | --- | --- |
| Machine (user) | You, in every project on this laptop | `enabledPlugins` in `~/.claude/settings.json` | Your own laptop; the default |
| Project | Everyone who works in this repository | `.claude/settings.json`, committed to the repo | A team repo where everyone should use Lantern |
| Folder (local) | You, in this repository only | `.claude/settings.local.json`, not committed | Trying Lantern in one repo without affecting others |

When Lantern is set at more than one scope, folder beats project and project beats machine. Project scope only turns the plugin on for teammates: each teammate still runs the project install once per clone to download it.

## The one-line commands

Publish Lantern’s repository as a plugin marketplace (a `.claude-plugin/marketplace.json` at the repo root listing the plugin), then offer two equivalent ways in. Replace `<owner>/lantern` with the real repository.

**Script (recommended): also installs the `lantern` command and checks everything**

```bash
# machine: every project on this laptop
curl -fsSL https://raw.githubusercontent.com/<owner>/lantern/main/install.sh | sh

# project: everyone in this repo (run in the repo, then commit .claude/settings.json)
curl -fsSL https://raw.githubusercontent.com/<owner>/lantern/main/install.sh | sh -s -- --scope project

# folder: only you, only this repo
curl -fsSL https://raw.githubusercontent.com/<owner>/lantern/main/install.sh | sh -s -- --scope local
```

**Claude Code only: no script, plugin only**

```bash
claude plugin install lantern --marketplace <owner>/lantern                    # machine
claude plugin install lantern --marketplace <owner>/lantern --scope project    # project
claude plugin install lantern --marketplace <owner>/lantern --scope local      # folder
```

The one-step `--marketplace` form needs Claude Code v2.1.292 or later; the script falls back to `claude plugin marketplace add <owner>/lantern` followed by `claude plugin install lantern@lantern` on older versions. Inside a running session, `/plugin install lantern --marketplace <owner>/lantern` does the same.

## What `install.sh` does

Every step is safe to re-run: running the script twice leaves the same result as running it once.

1. **Check prerequisites.** `claude` is on the PATH and its version is new enough; the OS and CPU are supported. If anything is missing, stop with one line saying what to install, and change nothing.
2. **For project or folder scope, check the folder.** The current folder must be inside a git repository, unless `--force` is passed. Print the repo root it will use.
3. **Install the `lantern` command.** Download the binary for this OS and CPU into `~/.local/bin` (no sudo), verify its checksum, and tell the user if `~/.local/bin` is not on their PATH.
4. **Install the plugin.** Run `claude plugin install lantern --marketplace <owner>/lantern --scope <scope> --yes`. The plugin bundles the MCP server, the hooks and the skill, so nothing else is written into `.mcp.json` or `settings.json` by hand.
5. **Leave `.lantern/` alone.** It is still created lazily on first use, as the backend doc describes; installing does not create it.
6. **Run `lantern doctor`** and print its result.
7. **Print next steps** in three lines: start `claude` in a project, run `lantern open` to see the dashboard, and for project scope, commit `.claude/settings.json` and tell teammates to run the same command.

Flags: `--scope user|project|local` (default `user`), `--version <tag>` to pin a release, `--yes` for no prompts in CI, `--dry-run` to print the steps without changing anything.

## Upgrade, uninstall and doctor

| Command | What it does |
| --- | --- |
| `lantern upgrade` | Updates the `lantern` binary and runs `claude plugin update lantern@lantern`. Tells the user to start a new session or run `/reload-plugins`. |
| `lantern uninstall [--scope ...]` | Runs `claude plugin uninstall lantern@lantern --scope <scope>` and removes the binary if no scope still uses it. Never deletes a project’s `.lantern/` or `docs/`; prints how to remove them by hand. |
| `lantern doctor` | Checks and prints a pass or fail line for each: Claude Code version; plugin installed and at which scopes; the MCP server shows as connected; the hooks are registered; the daemon can start and its port is free; `.lantern/` state for the current folder (none yet, healthy, or `lantern off`). Each failure line says how to fix it. |
| `lantern off` / `lantern on` | Turns Lantern off or on for one folder without uninstalling, as in the backend doc. |

Third-party marketplaces have auto-update off by default. The install script’s last lines should tell users they can turn it on for Lantern’s marketplace on the Marketplaces tab in /plugin, so they get new versions without running `lantern upgrade`.

## Locked-down machines and offline installs

Some machines block installing plugins from marketplaces, for example a work laptop or a wrapper like Apex agent that loads its own approved plugins. `install.sh --scope <scope>` should detect a refused install and offer these fallbacks, in order:

1. **Load from disk for each session.** Download the plugin as a `.zip` and start Claude with `claude --plugin-dir ~/.lantern/plugin.zip`. Where you can’t add flags, set `CLAUDE_CODE_PLUGIN_DIRS` to that path instead. Nothing is installed.
2. **Repository plugin.** Unpack the plugin into `<repo>/.claude/skills/lantern/`, with its `.claude-plugin/plugin.json`. Claude Code loads it for everyone in that repository without an install step.
3. **Standalone files.** `lantern init --standalone` writes the MCP server into the project’s `.mcp.json` and the hooks into `.claude/settings.json` directly, with no plugin at all.

An organization’s managed settings can turn off each of these. If all of them are refused, `lantern doctor` should say which setting blocked it, and the user falls back to the testing plan’s fake Claude client.

For machines without internet access, publish a release tarball containing the binary and the plugin `.zip`. `install.sh --from ./lantern-<version>.tar.gz` installs from it, using the fallbacks above.

## Acceptance checklist

The installer is done when each of these passes on macOS and Linux, from a clean machine with only Claude Code installed.

- [ ] Machine install: one command, then `claude` in any folder lists Lantern’s tools in `/mcp` and its skill under `/lantern:`.
- [ ] Project install: Lantern loads in that repo only; `.claude/settings.json` is the only repo file changed; a teammate who clones and runs the same command gets Lantern.
- [ ] Folder install: Lantern loads in that repo only, and nothing tracked by git changes.
- [ ] Running any install command twice changes nothing the second time.
- [ ] Installing creates no `.lantern/` folder; the first blocking question or publish does.
- [ ] `--dry-run` prints every step and changes nothing.
- [ ] With Claude Code missing or too old, the script stops before changing anything and says what to install.
- [ ] `lantern doctor` passes after each install and names the fix for each failure it finds.
- [ ] `lantern uninstall` removes the plugin and binary and leaves `.lantern/` and `docs/` untouched.
- [ ] With marketplace installs blocked, the script falls back to `--plugin-dir`, then the repository plugin, then standalone files, and says which one it used.

## Sources

- [Install and manage plugins](https://code.claude.com/docs/en/plugins/install.md): scopes, `claude plugin install`, `--marketplace`, `--scope`, `--yes`
- [Create a Claude Code plugin](https://code.claude.com/docs/en/plugins/create.md): plugin layout, `--plugin-dir`, `CLAUDE_CODE_PLUGIN_DIRS`, repository plugins
- [Connect Claude Code to tools via MCP](https://code.claude.com/docs/en/mcp.md): MCP scopes and precedence
