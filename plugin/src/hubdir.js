'use strict';
// ~/.lantern: the machine-wide folder the Lantern Hub reads. Every project
// announces itself in registry/<id>.json; every running daemon writes run/<id>.json
// (pid, port, token, heartbeat). One small file per project, so nothing is shared
// or locked and a crash can damage at most one entry. See "Lantern Hub — backend design.md".

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const STALE_HEARTBEAT_MS = 30000;

const hubHome = () => path.join(process.env.LANTERN_HOME || os.homedir(), '.lantern');
const registryDir = () => path.join(hubHome(), 'registry');
const runDir = () => path.join(hubHome(), 'run');
const settingsFile = () => path.join(hubHome(), 'hub.json');
const hubRunFile = () => path.join(hubHome(), 'hub-run.json');
const hubLogFile = () => path.join(hubHome(), 'logs', 'hub.log');

// Scratch projects in the system temp folder (tests, throwaway demos) are not
// announced unless LANTERN_HOME says where to announce them.
function shouldRegister(root) {
  if (process.env.LANTERN_HOME) return true;
  const tmp = fs.realpathSync(os.tmpdir());
  let real = root;
  try { real = fs.realpathSync(root); } catch { /* keep */ }
  return !(real === tmp || real.startsWith(tmp + path.sep));
}

function writeJson(file, obj, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function repoRootOf(root) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return null;
  try { return fs.realpathSync(r.stdout.trim()); } catch { return r.stdout.trim() || null; }
}

const safeId = (id) => String(id || '').replace(/[^\w-]/g, '');

// Creates or updates a project's registry entry; keeps what the user set (pinned) and when it was first seen.
function register(root, { id, name, project_name } = {}) {
  if (!id || !shouldRegister(root)) return null;
  const file = path.join(registryDir(), `${safeId(id)}.json`);
  const old = readJson(file, {}) || {};
  const entry = {
    pinned: false,
    last_summary: null,
    ...old,
    id,
    name: name || old.name || path.basename(root),
    root,
    repo_root: repoRootOf(root),
    project_name: project_name || old.project_name || path.basename(root),
    created_at: old.created_at || new Date().toISOString(),
    last_opened_at: new Date().toISOString(),
  };
  writeJson(file, entry, 0o600);
  return entry;
}

function updateRegistry(id, patch) {
  const file = path.join(registryDir(), `${safeId(id)}.json`);
  const old = readJson(file);
  if (!old) return null;
  const next = { ...old, ...patch };
  writeJson(file, next, 0o600);
  return next;
}

function readRegistry() {
  let names = [];
  try { names = fs.readdirSync(registryDir()).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.map((n) => readJson(path.join(registryDir(), n))).filter((e) => e && e.id && e.root);
}

function removeRegistry(id) {
  try { fs.unlinkSync(path.join(registryDir(), `${safeId(id)}.json`)); return true; } catch { return false; }
}

function writeRun(id, run) {
  writeJson(path.join(runDir(), `${safeId(id)}.json`), run, 0o600);
}

function removeRun(id, onlyPid) {
  const file = path.join(runDir(), `${safeId(id)}.json`);
  if (onlyPid) { const cur = readJson(file); if (cur && cur.pid !== onlyPid) return; }
  try { fs.unlinkSync(file); } catch { /* gone */ }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function isStale(run, now = Date.now()) {
  if (!run || !pidAlive(run.pid)) return true;
  const beat = Date.parse(run.heartbeat_at || run.started_at || 0);
  return !beat || now - beat > STALE_HEARTBEAT_MS;
}

// Every run file, with stale ones reported separately (the hub deletes them).
function readRuns() {
  let names = [];
  try { names = fs.readdirSync(runDir()).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.map((n) => ({ file: path.join(runDir(), n), run: readJson(path.join(runDir(), n)) }))
    .filter((x) => x.run && x.run.id);
}

module.exports = {
  hubHome, registryDir, runDir, settingsFile, hubRunFile, hubLogFile, shouldRegister, register, updateRegistry,
  readRegistry, removeRegistry, writeRun, removeRun, readRuns, isStale, pidAlive, writeJson, readJson, repoRootOf, STALE_HEARTBEAT_MS,
};
