'use strict';
// `lantern hub`: the Lantern Hub's local server. It serves the hub UI and a small
// /hub-api for it, on 127.0.0.1 only, behind a token kept in ~/.lantern/hub-run.json
// (mode 600). The UI talks only to this server, never to project daemons.

const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const hubdir = require('../hubdir');
const { VERSION } = require('../version');
const { Hub, HubError, readSettings } = require('./hub-core');

const WEB = path.resolve(__dirname, '..', '..', 'web-hub');
const STATIC = {
  '/hub.js': ['hub.js', 'text/javascript; charset=utf-8'],
  '/hub.css': ['hub.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['../web/favicon.svg', 'image/svg+xml'],
};

const same = (a, b) => {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function parseCookies(h) {
  const out = {};
  for (const part of String(h || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > 1e6) { reject(new HubError(413, 'body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new HubError(400, 'body must be JSON')); } });
    req.on('error', reject);
  });
}

class HubServer {
  constructor(opts = {}) {
    this.hub = opts.hub || new Hub();
    this.token = crypto.randomBytes(24).toString('hex');
    this.port = null;
    this.timers = [];
    this.startedAt = new Date().toISOString();
  }

  cookieName() { return `lantern_hub_${this.port}`; }
  hostOk(host) { return !!host && [`localhost:${this.port}`, `127.0.0.1:${this.port}`, `[::1]:${this.port}`].includes(String(host).toLowerCase()); }
  authed(req) { return same(parseCookies(req.headers.cookie)[this.cookieName()], this.token) || same(req.headers['x-lantern-token'], this.token); }
  url() { return `http://localhost:${this.port}/?t=${this.token}`; }

  async handle(req, res) {
    try {
      if (!this.hostOk(req.headers.host)) throw new HubError(421, 'unexpected Host header');
      const url = new URL(req.url, `http://localhost:${this.port}`);
      if (req.method === 'GET' && url.pathname === '/') return this.index(req, res, url);
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(WEB, file)), type);
      }
      if (!url.pathname.startsWith('/hub-api/')) return send(res, 404, { error: 'not found' });
      if (!this.authed(req)) throw new HubError(401, 'missing or wrong hub token');
      if (req.method === 'POST' && !/^application\/json/.test(req.headers['content-type'] || '')) throw new HubError(415, 'POST bodies must be JSON');
      const out = await this.route(req, url);
      return send(res, 200, out === undefined ? { ok: true } : out);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) this.log('error', req.method, req.url, err.stack || err.message);
      return send(res, status, { error: err.message, ...(err.extra || {}) });
    }
  }

  index(req, res, url) {
    const t = url.searchParams.get('t');
    if (t !== null) {
      if (!same(t, this.token)) return send(res, 401, '<p>That link has the wrong token. Run <code>lantern hub</code> again.</p>', 'text/html; charset=utf-8');
      return send(res, 302, '', 'text/plain', { location: '/', 'set-cookie': `${this.cookieName()}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Strict; Path=/` });
    }
    if (!this.authed(req)) return send(res, 401, '<p>Open the link <code>lantern hub</code> printed (it ends in <code>?t=…</code>).</p>', 'text/html; charset=utf-8');
    return send(res, 200, fs.readFileSync(path.join(WEB, 'index.html')), 'text/html; charset=utf-8');
  }

  async route(req, url) {
    const m = req.method;
    const p = url.pathname.replace('/hub-api', '');
    let match;
    if (m === 'GET' && p === '/health') return { ok: true, version: VERSION, pid: process.pid };
    if (m === 'GET' && p === '/projects') {
      const projects = await this.hub.projects();
      return { projects, totals: this.hub.totals(projects), settings: readSettings(), platform: process.platform, home: require('node:os').homedir() };
    }
    if (m === 'POST' && p === '/quit') { await readBody(req); setTimeout(() => { this.stop().finally(() => process.exit(0)); }, 100); return { ok: true }; }
    if (m === 'GET' && p === '/settings') return readSettings();
    if (m === 'POST' && p === '/settings') {
      const b = await readBody(req);
      const cur = readSettings();
      const next = { ...cur, ...pick(b, ['terminal', 'editor', 'open_in', 'default_parent', 'muted']), notifications: { ...cur.notifications, ...(b.notifications || {}) } };
      hubdir.writeJson(hubdir.settingsFile(), next, 0o600);
      return next;
    }
    if (m === 'POST' && p === '/check-folder') return this.hub.checkFolder((await readBody(req)).path, { plugin: true });
    if (m === 'POST' && p === '/pick-folder') { await readBody(req); return this.hub.pickFolder(); }
    if (m === 'POST' && p === '/new') return this.hub.create(await readBody(req));
    if (m === 'POST' && (match = p.match(/^\/projects\/([\w-]+)\/(start|stop|open|forget|locate|pin|terminal|editor|reveal)$/))) {
      const [, id, what] = match;
      const b = await readBody(req);
      if (what === 'start') { const c = await this.hub.start(id); return { ok: true, port: c.port }; }
      if (what === 'stop') return this.hub.stop(id, !!b.force);
      if (what === 'open') return this.hub.open(id);
      if (what === 'forget') return this.hub.forget(id);
      if (what === 'locate') return this.hub.locate(id, b.path);
      if (what === 'pin') return this.hub.pin(id, b.pinned !== false);
      return this.hub.action(id, what);
    }
    throw new HubError(404, `no route for ${m} ${p}`);
  }

  log(...parts) {
    try { fs.mkdirSync(path.dirname(hubdir.hubLogFile()), { recursive: true }); fs.appendFileSync(hubdir.hubLogFile(), `${new Date().toISOString()} ${parts.join(' ')}\n`); } catch { /* ignore */ }
  }

  async listen(preferred) {
    this.server = http.createServer((req, res) => this.handle(req, res));
    const start = Number(process.env.LANTERN_HUB_PORT) || preferred || 5900;
    for (let port = start; port < start + 50; port++) {
      const ok = await new Promise((resolve) => {
        const onErr = () => resolve(false);
        this.server.once('error', onErr);
        this.server.listen(port, '127.0.0.1', () => { this.server.off('error', onErr); resolve(true); });
      });
      if (ok) { this.port = this.server.address().port; return; }
    }
    throw new Error(`no free port from ${start}`);
  }

  async start(preferred) {
    await this.listen(preferred);
    hubdir.writeJson(hubdir.hubRunFile(), { pid: process.pid, port: this.port, token: this.token, started_at: this.startedAt, version: VERSION }, 0o600);
    // Keep notifications flowing even when no hub window is open.
    this.timers.push(setInterval(() => { this.hub.projects().catch(() => {}); }, 3000));
    this.timers.forEach((t) => t.unref && t.unref());
    this.log(`hub ${VERSION} pid ${process.pid} on 127.0.0.1:${this.port}`);
    return { port: this.port, url: this.url() };
  }

  async stop() {
    this.timers.forEach(clearInterval);
    const cur = hubdir.readJson(hubdir.hubRunFile());
    if (cur && cur.pid === process.pid) { try { fs.unlinkSync(hubdir.hubRunFile()); } catch { /* gone */ } }
    this.server.closeAllConnections?.();
    await new Promise((r) => this.server.close(() => r()));
  }
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (k in obj) out[k] = obj[k];
  return out;
}

function portAnswers(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

// The running hub, if any (its run file is fresh and its port answers).
async function findHub() {
  const run = hubdir.readJson(hubdir.hubRunFile());
  if (!run || !hubdir.pidAlive(run.pid) || !(await portAnswers(run.port))) return null;
  return { ...run, url: `http://localhost:${run.port}/?t=${run.token}` };
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref(); } catch { /* print only */ }
}

// `lantern hub`: reuse a running hub or start one in the background; `--foreground` runs it here.
async function runHub(args) {
  const existing = await findHub();
  if (args.stop) {
    if (!existing) { console.log('The hub is not running.'); return; }
    process.kill(existing.pid, 'SIGTERM');
    console.log('Stopped the Lantern Hub. Projects keep running.');
    return;
  }
  if (existing) {
    console.log(`Lantern Hub is already running: ${existing.url}`);
    if (!args['no-browser']) openBrowser(existing.url);
    return;
  }
  if (args.foreground) {
    const server = new HubServer();
    const r = await server.start(Number(args.port) || undefined);
    console.log(`Lantern Hub ${VERSION}: ${r.url}`);
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.stop().finally(() => process.exit(0)));
    return;
  }
  const out = fs.openSync((fs.mkdirSync(path.dirname(hubdir.hubLogFile()), { recursive: true }), hubdir.hubLogFile()), 'a');
  const child = spawn(process.execPath, [path.resolve(__dirname, '..', '..', 'bin', 'lantern.js'), 'hub', '--foreground', ...(args.port ? ['--port', String(args.port)] : [])], { detached: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const h = await findHub();
    if (h) {
      console.log(`Lantern Hub: ${h.url}`);
      if (!args['no-browser']) openBrowser(h.url);
      return;
    }
  }
  throw new Error(`the hub did not start; see ${hubdir.hubLogFile()}`);
}

module.exports = { HubServer, runHub, findHub };
