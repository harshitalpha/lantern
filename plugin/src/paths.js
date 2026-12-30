'use strict';
// Where a project's Lantern state lives, and the lazy-setup rules around it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { defaultConfig } = require('./config');

const LANTERN_DIR = '.lantern';
const OFF_MARKER = '.lantern-off';

function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

// Walk up from `start` to the folder that already has `.lantern/` (or the
// opt-out marker). Stops below the home directory so a stray ~/.lantern does
// not capture every project. Falls back to `start` itself.
function findRoot(start) {
  const from = path.resolve(start || process.cwd());
  const home = os.homedir();
  let cur = from;
  for (;;) {
    if (cur !== home || from === home) {
      if (exists(path.join(cur, LANTERN_DIR)) || exists(path.join(cur, OFF_MARKER))) return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur || cur === home) break;
    cur = parent;
  }
  return from;
}

function projectPaths(root) {
  const dir = path.join(root, LANTERN_DIR);
  return {
    root,
    dir,
    config: path.join(dir, 'lantern.json'),
    db: path.join(dir, 'lantern.db'),
    lock: path.join(dir, 'daemon.lock'),
    token: path.join(dir, 'token'),
    sessions: path.join(dir, 'sessions'),
    revisions: path.join(dir, 'revisions'),
    templates: path.join(dir, 'templates'),
    cache: path.join(dir, 'cache', 'rendered'),
    logs: path.join(dir, 'logs'),
    log: path.join(dir, 'logs', 'daemon.log'),
    gitignore: path.join(dir, '.gitignore'),
    paused: path.join(dir, 'paused'),
    off: path.join(root, OFF_MARKER),
  };
}

function isOff(root) {
  return exists(path.join(root, OFF_MARKER));
}

function isSetUp(root) {
  return exists(projectPaths(root).config);
}

// A project that committed its own Lantern setup (`lantern init --commit`)
// registers a `lantern` server in its .mcp.json. The global plugin copy then
// stays quiet in that folder so nothing runs twice.
function hasCommittedProjectSetup(root) {
  try {
    const mcp = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
    return !!(mcp && mcp.mcpServers && mcp.mcpServers.lantern);
  } catch {
    return false;
  }
}

function writeIfMissing(file, content, mode) {
  try {
    fs.writeFileSync(file, content, { flag: 'wx', mode });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

// Creates `.lantern/` on first use. Idempotent and safe when two processes
// race (every file is created with O_EXCL).
function ensureSetup(root) {
  const p = projectPaths(root);
  for (const d of [p.dir, p.sessions, p.revisions, p.templates, p.cache, p.logs]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const cfg = defaultConfig(root);
  cfg.project_id = crypto.randomUUID();
  writeIfMissing(p.config, JSON.stringify(cfg, null, 2) + '\n');
  writeIfMissing(p.token, crypto.randomBytes(24).toString('hex') + '\n', 0o600);
  // Only lantern.json and templates/ are meant to be committed.
  writeIfMissing(p.gitignore, [
    '# Lantern: commit lantern.json and templates/, ignore the rest',
    '*',
    '!.gitignore',
    '!lantern.json',
    '!templates/',
    '!templates/**',
    '',
  ].join('\n'));
  // Announce the project to the machine-wide registry (~/.lantern/registry) for the Lantern Hub.
  try {
    const stored = JSON.parse(fs.readFileSync(p.config, 'utf8'));
    require('./hubdir').register(root, { id: stored.project_id, name: stored.project_name, project_name: stored.project_name });
  } catch { /* the registry is optional */ }
  return p;
}

function readToken(root) {
  return fs.readFileSync(projectPaths(root).token, 'utf8').trim();
}

module.exports = {
  LANTERN_DIR,
  OFF_MARKER,
  exists,
  findRoot,
  projectPaths,
  isOff,
  isSetUp,
  hasCommittedProjectSetup,
  ensureSetup,
  readToken,
};
