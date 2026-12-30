'use strict';
// Finds (or starts) a project's daemon and talks to it. Used by the CLI,
// hooks and the MCP server; none of them touch lantern.db directly.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { projectPaths, readToken } = require('./paths');
const { isAlive } = require('./proc');

const BIN = path.join(__dirname, '..', 'bin', 'lantern.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function request({ port, token, method = 'GET', pathname, body, timeoutMs = 10000, signal }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      agent: false,
      signal,
      headers: {
        'x-lantern-token': token,
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('Lantern daemon did not answer in time'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function health(port, token) {
  try {
    const r = await request({ port, token, pathname: '/api/health', timeoutMs: 1500 });
    return r.status === 200 ? r.json : null;
  } catch {
    return null;
  }
}

function spawnDaemon(root) {
  const p = projectPaths(root);
  fs.mkdirSync(p.logs, { recursive: true });
  const out = fs.openSync(p.log, 'a');
  const child = spawn(process.execPath, [BIN, 'daemon', '--root', root], {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

function connection(root, info, token) {
  return { root, port: info.port, pid: info.pid, token, url: `http://localhost:${info.port}/?t=${token}` };
}

// Returns {port, token, url, pid, spawned} for a running daemon, starting one
// if needed. `.lantern/` must already exist.
async function ensureDaemon(root, { start = true, timeoutMs = 10000 } = {}) {
  const p = projectPaths(root);
  const token = readToken(root);
  const deadline = Date.now() + timeoutMs;
  let spawned = false;
  while (Date.now() < deadline) {
    const info = readLock(p.lock);
    if (info && info.port && isAlive(info.pid)) {
      const h = await health(info.port, token);
      if (h && h.ok) return { ...connection(root, info, token), spawned, version: h.version };
    }
    const age = info && info.started_at ? Date.now() - Date.parse(info.started_at) : Infinity;
    // A lock is stale if its process is gone, or if it never became healthy
    // (its pid was probably reused by an unrelated process).
    const stale = info && (!isAlive(info.pid) || age > 15000);
    if (!info || stale) {
      if (stale) { try { fs.unlinkSync(p.lock); } catch { /* raced */ } }
      if (!start) return null;
      if (!spawned) { spawnDaemon(root); spawned = true; }
    }
    await sleep(80);
  }
  throw new Error(`the Lantern daemon did not start within ${Math.round(timeoutMs / 1000)} s; see ${p.log}`);
}

// Running daemon only; never starts one.
async function findDaemon(root) {
  const p = projectPaths(root);
  let token;
  try { token = readToken(root); } catch { return null; }
  const info = readLock(p.lock);
  if (!info || !info.port || !isAlive(info.pid)) return null;
  const h = await health(info.port, token);
  return h && h.ok ? { ...connection(root, info, token), version: h.version } : null;
}

async function call(conn, method, pathname, body, opts = {}) {
  const r = await request({ port: conn.port, token: conn.token, method, pathname, body, ...opts });
  if (r.status >= 400) {
    const msg = (r.json && r.json.error) || r.text || `HTTP ${r.status}`;
    const err = new Error(msg);
    err.status = r.status;
    err.errors = r.json && r.json.errors;
    throw err;
  }
  return r.json;
}

module.exports = { request, health, ensureDaemon, findDaemon, call, spawnDaemon, readLock };
