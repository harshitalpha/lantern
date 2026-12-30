'use strict';
// The Lantern Hub's brain: reads ~/.lantern (registry + run files), asks each
// running daemon for its summary, and starts, stops and opens projects through
// the `lantern` CLI and the daemons' own APIs. The hub keeps no database:
// delete it and nothing is lost. See "Lantern Hub — backend design.md".

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const hubdir = require('../hubdir');
const { request } = require('../client');
const { projectPaths, exists, isOff, isSetUp } = require('../paths');

const CLI = path.resolve(__dirname, '..', '..', 'bin', 'lantern.js');

class HubError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

// ---- reading the machine registry ----------------------------------------------------

// Synchronous, no HTTP: what `lantern list` prints. Stale run files are cleaned up here,
// after copying the daemon's last known counts into the registry entry.
function listProjects() {
  const runs = new Map();
  for (const { run } of hubdir.readRuns()) {
    if (hubdir.isStale(run)) {
      hubdir.updateRegistry(run.id, { last_summary: run.last_summary || undefined, last_active_at: run.heartbeat_at });
      hubdir.removeRun(run.id);
    } else runs.set(run.id, run);
  }
  return hubdir.readRegistry().map((e) => {
    const run = runs.get(e.id);
    return {
      id: e.id,
      name: e.name,
      root: e.root,
      repo_root: e.repo_root || null,
      project_name: e.project_name || e.name,
      pinned: !!e.pinned,
      created_at: e.created_at,
      last_opened_at: e.last_opened_at,
      last_active_at: e.last_active_at || null,
      missing: !exists(e.root),
      running: !!run,
      port: run ? run.port : null,
      pid: run ? run.pid : null,
      summary: run ? run.last_summary || e.last_summary || null : e.last_summary || null,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

const DEFAULT_SETTINGS = {
  notifications: { blocking: true, review: true, tests: true },
  muted: [],
  default_parent: null,
  terminal: 'default',
  editor: 'vscode',
  open_in: 'browser',
};

function readSettings() {
  const stored = hubdir.readJson(hubdir.settingsFile(), {}) || {};
  const home = os.homedir();
  const parent = stored.default_parent || (exists(path.join(home, 'code')) ? path.join(home, 'code') : home);
  return { ...DEFAULT_SETTINGS, ...stored, notifications: { ...DEFAULT_SETTINGS.notifications, ...(stored.notifications || {}) }, default_parent: parent };
}

// ---- actions on the machine (replaceable in tests) -------------------------------------

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // shell quote
const as = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); // AppleScript string

const defaultRunner = {
  // Fire and forget.
  open(cmd, args) {
    try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); return true; } catch { return false; }
  },
  // Wait for the result.
  run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout || 60000, cwd: opts.cwd });
    return { status: r.error ? 127 : r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  },
};

const defaultNotifier = {
  notify(title, body) {
    if (process.env.LANTERN_HUB_NO_NOTIFY === '1') return;
    if (process.platform === 'darwin') spawn('osascript', ['-e', `display notification "${as(body)}" with title "${as(title)}"`], { stdio: 'ignore', detached: true }).unref();
    else if (process.platform === 'linux') spawn('notify-send', [title, body], { stdio: 'ignore', detached: true }).unref();
  },
};

class Hub {
  constructor({ runner = defaultRunner, notifier = defaultNotifier } = {}) {
    this.runner = runner;
    this.notifier = notifier;
    this.live = new Map(); // project id -> last summary fetched from its daemon
    this.seeded = false;
    this.prev = new Map();
  }

  // ---- the list -----------------------------------------------------------------------

  async refresh() {
    const rows = listProjects();
    await Promise.all(rows.filter((r) => r.running).map(async (r) => {
      const run = hubdir.readRuns().find((x) => x.run.id === r.id);
      if (!run) return;
      try {
        const res = await request({ port: run.run.port, token: run.run.token, method: 'GET', pathname: '/api/summary' });
        if (res.status === 200 && res.json) this.live.set(r.id, res.json);
      } catch { /* the daemon is busy or going away: keep the last one */ }
    }));
    this.notifyChanges(rows);
    return rows;
  }

  async projects() {
    const rows = await this.refresh();
    return rows.map((r) => ({ ...r, summary: r.running && this.live.get(r.id) ? this.live.get(r.id) : r.summary }));
  }

  totals(rows) {
    const running = rows.filter((r) => r.running);
    return {
      projects: rows.length,
      running: running.length,
      stopped: rows.filter((r) => !r.running && !r.missing).length,
      missing: rows.filter((r) => r.missing).length,
      blocking: running.reduce((n, r) => n + ((r.summary && r.summary.blocking_questions) || 0), 0),
      needs_you: rows.filter((r) => r.summary && (r.summary.blocking_questions || r.summary.pending_reviews || r.summary.failing_tests)).length,
    };
  }

  // One system notification per new blocking question, new review or newly failing tests.
  notifyChanges(rows) {
    const s = readSettings();
    const next = new Map();
    for (const r of rows) if (r.running && this.live.has(r.id)) next.set(r.id, this.live.get(r.id));
    if (this.seeded) {
      for (const [id, now] of next) {
        const before = this.prev.get(id);
        const row = rows.find((x) => x.id === id);
        if (!before || s.muted.includes(id)) continue;
        const known = new Set((before.waiting || []).map((w) => w.id));
        if (s.notifications.blocking) {
          for (const w of (now.waiting || []).filter((x) => !known.has(x.id))) this.notifier.notify(row.name, `${w.session_label || 'Claude'} asks: ${w.title}`);
        }
        if (s.notifications.review && now.pending_reviews > before.pending_reviews) this.notifier.notify(row.name, 'A document is ready for your review');
        if (s.notifications.tests && now.failing_tests > 0 && before.failing_tests === 0) this.notifier.notify(row.name, `${now.failing_tests} test${now.failing_tests > 1 ? 's are' : ' is'} failing`);
      }
    }
    this.prev = next;
    this.seeded = true;
  }

  entry(id) {
    const e = hubdir.readRegistry().find((x) => x.id === id);
    if (!e) throw new HubError(404, 'That project is not in the hub (it may have been forgotten).');
    return e;
  }

  // ---- start, stop, open ------------------------------------------------------------------

  async start(id) {
    const e = this.entry(id);
    if (!exists(e.root)) throw new HubError(409, `Folder not found: ${e.root}`);
    if (isOff(e.root)) throw new HubError(409, `Lantern is switched off in ${e.root} (lantern on).`);
    return this.startRoot(e.root);
  }

  async startRoot(root) {
    const r = this.runner.run(process.execPath, [CLI, 'open', root, '--no-browser'], { timeout: 30000 });
    if (r.status !== 0) throw new HubError(500, `Could not start Lantern: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
    const { findDaemon } = require('../client');
    const conn = await findDaemon(root);
    if (!conn) throw new HubError(500, 'The daemon started but did not answer. See .lantern/logs/daemon.log in the project.');
    return conn;
  }

  async stop(id, force = false) {
    const e = this.entry(id);
    const run = hubdir.readRuns().find((x) => x.run.id === id && !hubdir.isStale(x.run));
    if (!run) return { ok: true, already: true };
    const res = await request({ port: run.run.port, token: run.run.token, method: 'POST', pathname: '/api/daemon/shutdown', body: { force } });
    if (res.status === 409) throw new HubError(409, (res.json && res.json.error) || 'Busy', { busy: true, reasons: (res.json && res.json.reasons) || [] });
    if (res.status >= 400) throw new HubError(500, (res.json && res.json.error) || `Stop failed (${res.status})`);
    for (let i = 0; i < 60 && hubdir.readRuns().some((x) => x.run.id === id); i++) await new Promise((r) => setTimeout(r, 100));
    this.live.delete(id);
    void e;
    return { ok: true };
  }

  async open(id) {
    const conn = await this.start(id);
    hubdir.updateRegistry(id, { last_opened_at: new Date().toISOString() });
    return { url: conn.url, port: conn.port };
  }

  forget(id) {
    this.entry(id);
    hubdir.removeRegistry(id);
    this.live.delete(id);
    return { ok: true };
  }

  pin(id, pinned) {
    this.entry(id);
    hubdir.updateRegistry(id, { pinned: !!pinned });
    return { ok: true };
  }

  // A moved project: point its registry entry at the new folder, if that folder really is this project.
  locate(id, newRoot) {
    const e = this.entry(id);
    const root = path.resolve(String(newRoot || ''));
    if (!exists(root)) throw new HubError(400, `${root} does not exist.`);
    const cfg = hubdir.readJson(projectPaths(root).config);
    if (!cfg || cfg.project_id !== e.id) throw new HubError(409, 'That folder has a different Lantern project (or none). Pick the folder that contains this project’s .lantern/.');
    hubdir.updateRegistry(id, { root, repo_root: hubdir.repoRootOf(root) });
    return { ok: true, root };
  }

  // ---- the machine's apps ------------------------------------------------------------------

  openTerminal(root, instruction) {
    const s = readSettings();
    const cmd = `cd ${q(root)} && claude${instruction ? ` ${q(instruction)}` : ''}`;
    if (process.platform === 'darwin') {
      if (s.terminal === 'iTerm') {
        return this.runner.open('osascript', ['-e', 'tell application "iTerm" to activate', '-e', `tell application "iTerm" to create window with default profile command "${as(`sh -c ${q(cmd)}`)}"`]);
      }
      return this.runner.open('osascript', ['-e', `tell application "Terminal" to do script "${as(cmd)}"`, '-e', 'tell application "Terminal" to activate']);
    }
    return this.runner.open('x-terminal-emulator', ['-e', 'sh', '-c', `${cmd}; exec $SHELL`]);
  }

  openEditor(root) {
    const s = readSettings();
    const apps = { vscode: ['Visual Studio Code', 'code'], cursor: ['Cursor', 'cursor'], jetbrains: ['IntelliJ IDEA', 'idea'] };
    const [app, bin] = apps[s.editor] || apps.vscode;
    return process.platform === 'darwin' ? this.runner.open('open', ['-a', app, root]) : this.runner.open(bin, [root]);
  }

  reveal(root) {
    return process.platform === 'darwin' ? this.runner.open('open', ['-R', root]) : this.runner.open('xdg-open', [root]);
  }

  action(id, what) {
    const e = this.entry(id);
    if (!exists(e.root)) throw new HubError(409, `Folder not found: ${e.root}`);
    if (what === 'terminal') this.openTerminal(e.root);
    else if (what === 'editor') this.openEditor(e.root);
    else if (what === 'reveal') this.reveal(e.root);
    else throw new HubError(400, `unknown action ${what}`);
    return { ok: true };
  }

  pickFolder() {
    if (process.platform !== 'darwin') throw new HubError(501, 'The folder picker is only available on macOS here. Type the folder path instead.');
    const r = this.runner.run('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose a project folder")'], { timeout: 300000 });
    if (r.status !== 0) return { path: null };
    return { path: r.stdout.trim().replace(/\/$/, '') };
  }

  // ---- New Lantern ---------------------------------------------------------------------------

  // `plugin: true` also asks Claude Code whether the Lantern plugin is installed (a second or so).
  checkFolder(p, { plugin = false } = {}) {
    const folder = path.resolve(String(p || ''));
    const out = { path: folder, exists: exists(folder), is_dir: false, git: null, has_lantern: false, off: false, registered: false, default_name: path.basename(folder) };
    if (!out.exists) return out;
    out.is_dir = fs.statSync(folder).isDirectory();
    if (!out.is_dir) return out;
    out.has_lantern = isSetUp(folder);
    out.off = isOff(folder);
    out.registered = hubdir.readRegistry().some((e) => e.root === folder);
    const inside = this.runner.run('git', ['rev-parse', '--show-toplevel'], { cwd: folder, timeout: 5000 });
    if (inside.status === 0) {
      const branch = this.runner.run('git', ['branch', '--show-current'], { cwd: folder, timeout: 5000 }).stdout.trim();
      const dirty = this.runner.run('git', ['status', '--porcelain'], { cwd: folder, timeout: 5000 }).stdout.trim();
      out.git = { inside: true, branch: branch || null, clean: !dirty };
    } else out.git = { inside: false };
    if (plugin) {
      try {
        const inst = require('../installer');
        out.plugin_installed = inst.claudeVersion() ? inst.installed(folder).length > 0 || !!(hubdir.readJson(path.join(folder, '.mcp.json'), {}).mcpServers || {}).lantern : null;
      } catch { out.plugin_installed = null; }
    }
    const cfg = out.has_lantern ? hubdir.readJson(projectPaths(folder).config) : null;
    if (cfg && cfg.project_name) out.default_name = cfg.project_name;
    return out;
  }

  async create(b) {
    const mode = b.mode === 'new' ? 'new' : 'existing';
    let root;
    if (mode === 'new') {
      const parent = path.resolve(String(b.parent || readSettings().default_parent));
      const name = String(b.folder_name || '').trim();
      if (!name || /[\\/]/.test(name) || name === '.' || name === '..') throw new HubError(400, 'Give the new folder a plain name (no slashes).');
      if (!exists(parent)) throw new HubError(400, `${parent} does not exist.`);
      root = path.join(parent, name);
      if (exists(root)) throw new HubError(409, `${root} already exists. Use "Existing folder" to add Lantern to it.`);
      fs.mkdirSync(root);
      if (b.git_init) this.runner.run('git', ['init', '-q'], { cwd: root, timeout: 10000 });
    } else {
      root = path.resolve(String(b.folder || ''));
      if (!exists(root) || !fs.statSync(root).isDirectory()) throw new HubError(400, `${root} is not a folder.`);
    }
    if (isOff(root)) throw new HubError(409, 'Lantern is switched off in that folder. Run `lantern on` there first.');
    const name = String(b.name || '').trim() || path.basename(root);
    const init = this.runner.run(process.execPath, [CLI, 'init', root, '--name', name]);
    if (init.status !== 0) throw new HubError(500, `lantern init failed: ${(init.stderr || init.stdout).trim()}`);
    const conn = await this.startRoot(root);
    const instruction = String(b.instruction || '').trim();
    const start = b.start_claude || 'none';
    const out = { root, name, url: `${conn.url}#questions`, claude: 'none' };
    if (instruction && start === 'terminal') { this.openTerminal(root, instruction); out.claude = 'terminal'; }
    else if (instruction && start === 'background') {
      try {
        await request({ port: conn.port, token: conn.token, method: 'POST', pathname: '/api/messages', body: { target: 'new', body: instruction } }).then((r) => {
          if (r.status >= 400) throw new Error((r.json && r.json.error) || `HTTP ${r.status}`);
        });
        out.claude = 'background';
      } catch (err) { out.claude = 'failed'; out.claude_error = err.message; }
    }
    return out;
  }
}

module.exports = { Hub, HubError, listProjects, readSettings, DEFAULT_SETTINGS, CLI };
