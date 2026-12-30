'use strict';
// Shared test helpers: throwaway project folders and an in-process daemon.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

process.env.LANTERN_PORT = '0'; // OS-assigned port for in-process daemons
process.env.LANTERN_ASK_HOLD_SECONDS = process.env.LANTERN_ASK_HOLD_SECONDS || '1';

const { ensureSetup, readToken } = require('../src/paths');
const { Daemon } = require('../src/daemon');
const { request } = require('../src/client');

const BIN = path.join(__dirname, '..', 'bin', 'lantern.js');

function tmpProject(name = 'proj') {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lantern-test-'));
  const root = path.join(base, name);
  fs.mkdirSync(root);
  return root;
}

async function startDaemon(root) {
  ensureSetup(root);
  const daemon = new Daemon(root);
  const r = await daemon.start();
  if (!r.started) throw new Error('daemon did not start');
  const token = readToken(root);
  const api = async (method, pathname, body, opts = {}) => {
    const res = await request({ port: daemon.port, token: opts.token === undefined ? token : opts.token, method, pathname, body, timeoutMs: opts.timeoutMs || 10000 });
    return res;
  };
  return { daemon, port: daemon.port, token, api };
}

// Opens the dashboard WebSocket and collects events.
function openWs(port, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?t=${token}`);
    const events = [];
    const waiters = [];
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      events.push(msg);
      for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    };
    ws.onerror = (e) => reject(e.error || new Error('ws error'));
    ws.onopen = () => resolve({
      ws,
      events,
      next(type, timeoutMs = 3000) {
        const hit = events.find((m) => m.type === type && !m.__taken);
        if (hit) { hit.__taken = true; return Promise.resolve(hit); }
        return new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error(`no ${type} event within ${timeoutMs} ms`)), timeoutMs);
          waiters.push({ match: (m) => m.type === type && !m.__taken && (m.__taken = true), resolve: (m) => { clearTimeout(t); res(m); } });
        });
      },
      close() { ws.close(); },
    });
  });
}

// Runs the CLI as a child process, optionally feeding stdin.
function runCli(args, { cwd, env = {}, input, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`lantern ${args.join(' ')} timed out\n${stderr}`)); }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    if (input !== undefined) child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
    else child.stdin.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Stops a daemon that a child process started in `root`, if any.
async function stopDaemonIn(root) {
  const { findDaemon, call } = require('../src/client');
  const fsx = require('node:fs');
  const conn = await findDaemon(root).catch(() => null);
  if (!conn) return;
  await call(conn, 'POST', '/internal/shutdown', {}).catch(() => {});
  const lock = require('../src/paths').projectPaths(root).lock;
  for (let i = 0; i < 50 && fsx.existsSync(lock); i++) await sleep(50);
}

// Polls until fn() returns something truthy.
async function until(fn, timeoutMs = 5000, stepMs = 50) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(stepMs);
  }
}

module.exports = { tmpProject, startDaemon, openWs, runCli, sleep, stopDaemonIn, until, BIN };
