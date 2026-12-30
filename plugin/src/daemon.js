'use strict';
// The Lantern daemon: one per project folder. It owns lantern.db and serves
//   - the dashboard (static files, REST under /api, live events on /ws)
//   - the internal API under /internal that hooks and MCP servers call.
// Binds 127.0.0.1 only and checks a per-project token on every API call.

const http = require('node:http');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { Store, newId } = require('./store');
const { projectPaths, readToken } = require('./paths');
const { readConfig, PHASES, MAX_ASK_HOLD_SECONDS } = require('./config');
const { acceptUpgrade } = require('./ws');
const { isAlive, terminalOf } = require('./proc');
const Q = require('./questions');
const { ArtifactService } = require('./artifact-service');
const { normalizePublish } = require('./artifacts');
const { DecisionService } = require('./decision-service');
const { WorkService } = require('./work-service');
const { isTestCommand, parseTestOutput } = require('./test-parsers');
const { VERSION } = require('./version');

const WEB_DIR = path.join(__dirname, '..', 'web');
const STATIC = {
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/artifacts.js': ['artifacts.js', 'text/javascript; charset=utf-8'],
  '/specs.js': ['specs.js', 'text/javascript; charset=utf-8'],
  '/screens.js': ['screens.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const MAX_BODY = 1 << 20;

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const hubdir = require('./hubdir');

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function portAnswers(port, host) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(250, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

class Daemon {
  constructor(root, opts = {}) {
    this.root = root;
    this.paths = projectPaths(root);
    this.opts = opts;
    this.config = readConfig(root);
    this.token = readToken(root);
    this.clients = new Set();
    this.waiters = new Set();
    this.inboxWaiters = new Set();
    this.timers = [];
    this.lastActivity = Date.now();
    this.startedAt = new Date().toISOString();
    this.stopping = false;
  }

  log(...parts) {
    const line = `${new Date().toISOString()} ${parts.join(' ')}\n`;
    try { fs.appendFileSync(this.paths.log, line); } catch { /* ignore */ }
    if (this.opts.verbose) process.stderr.write(line);
  }

  // ---- lifecycle -----------------------------------------------------------

  acquireLock() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(this.paths.lock, JSON.stringify({
          pid: process.pid, port: null, started_at: this.startedAt, version: VERSION,
        }) + '\n', { flag: 'wx' });
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const info = readLock(this.paths.lock);
        if (info && isAlive(info.pid)) return false;
        try { fs.unlinkSync(this.paths.lock); } catch { /* raced */ }
      }
    }
    return false;
  }

  async start() {
    if (!this.acquireLock()) {
      const info = readLock(this.paths.lock);
      return { started: false, existing: info };
    }
    try {
      this.store = new Store(this.paths.db);
      this.store.ensureProject({ id: this.config.project_id, name: this.config.project_name, root: this.root });
      this.artifacts = new ArtifactService(this);
      this.decisions = new DecisionService(this);
      this.work = new WorkService(this);
      this.server = http.createServer((req, res) => this.handle(req, res));
      this.server.on('upgrade', (req, socket) => this.upgrade(req, socket));
      this.port = await this.listen();
      writeJsonAtomic(this.paths.lock, {
        pid: process.pid, port: this.port, started_at: this.startedAt, version: VERSION,
      });
    } catch (err) {
      this.releaseLock();
      throw err;
    }
    this.announce();
    this.timers.push(setInterval(() => this.heartbeat(), 10000));
    this.timers.push(setInterval(() => this.sweepDeadlines(), 1000));
    this.timers.push(setInterval(() => this.sweepSessions(), 5000));
    this.timers.push(setInterval(() => this.pingClients(), 25000));
    this.timers.push(setInterval(() => this.maybeIdleShutdown(), 60000));
    for (const t of this.timers) t.unref();
    this.log(`daemon ${VERSION} pid ${process.pid} listening on 127.0.0.1:${this.port} for ${this.root}`);
    return { started: true, port: this.port, url: this.url() };
  }

  // ---- the machine-wide hub folder (~/.lantern) ---------------------------------------

  // A project's id is created once and never changes; old projects without one get it now.
  ensureProjectId() {
    if (this.config.project_id) return this.config.project_id;
    let stored = {};
    try { stored = JSON.parse(fs.readFileSync(this.paths.config, 'utf8')); } catch { /* fresh */ }
    if (!stored.project_id) { stored.project_id = require('node:crypto').randomUUID(); writeJsonAtomic(this.paths.config, stored); }
    this.config.project_id = stored.project_id;
    return stored.project_id;
  }

  announce() {
    try {
      const id = this.ensureProjectId();
      hubdir.register(this.root, { id, name: this.config.project_name, project_name: this.config.project_name });
      this.writeRunFile();
    } catch (err) { this.log('could not write the hub registry:', err.message); }
  }

  writeRunFile() {
    const id = this.config.project_id;
    if (!id || !hubdir.shouldRegister(this.root)) return;
    hubdir.writeRun(id, {
      id, pid: process.pid, port: this.port, token: this.token, root: this.root,
      started_at: this.startedAt, heartbeat_at: new Date().toISOString(), version: VERSION, last_summary: this.safeSummary(),
    });
  }

  heartbeat() {
    try { this.writeRunFile(); } catch (err) { this.log('heartbeat failed:', err.message); }
  }

  safeSummary() {
    try { return this.summary(); } catch { return null; }
  }

  // One call per project for the hub's list.
  summary() {
    const open = this.store.listQuestions({ status: 'open' });
    const arts = this.store.listArtifacts();
    const p = this.projectView();
    const last = this.store.listEvents({ limit: 1 })[0];
    return {
      name: this.config.project_name,
      phase: p.phase_name,
      sessions: this.sessionsView().filter((s) => s.status !== 'ended').map((s) => ({ id: s.id, label: s.label, status: s.status, activity: s.current_activity })),
      blocking_questions: open.filter((q) => q.blocking).length,
      pending_reviews: arts.filter((a) => a.status === 'needs_review' || a.status === 'draft').length,
      failing_tests: this.work.testsView().totals.fail,
      last_activity_at: last ? last.created_at : this.startedAt,
      waiting: open.filter((q) => q.blocking).slice(0, 5).map((q) => ({ id: q.id, title: q.title, session_label: q.session_label || null, created_at: q.created_at })),
    };
  }

  async listen() {
    const envPort = process.env.LANTERN_PORT;
    if (envPort !== undefined && envPort !== '') {
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(Number(envPort), '127.0.0.1', () => { this.server.off('error', reject); resolve(); });
      });
      return this.server.address().port;
    }
    const preferred = Number(this.config.preferred_port) || 5000;
    for (let port = preferred; port < preferred + 100; port++) {
      // Skip ports something already answers on, including over IPv6, so the
      // browser's "localhost" never lands on another app (macOS AirPlay sits on 5000).
      if (await portAnswers(port, '127.0.0.1') || await portAnswers(port, '::1')) continue;
      try {
        await new Promise((resolve, reject) => {
          const onErr = (err) => { this.server.off('listening', onOk); reject(err); };
          const onOk = () => { this.server.off('error', onErr); resolve(); };
          this.server.once('error', onErr);
          this.server.once('listening', onOk);
          this.server.listen(port, '127.0.0.1');
        });
        return port;
      } catch (err) {
        if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      }
    }
    throw new Error(`no free port between ${preferred} and ${preferred + 99}`);
  }

  url() {
    return `http://localhost:${this.port}/?t=${this.token}`;
  }

  releaseLock() {
    const info = readLock(this.paths.lock);
    if (info && info.pid === process.pid) {
      try { fs.unlinkSync(this.paths.lock); } catch { /* ignore */ }
    }
  }

  async stop(reason = 'stop') {
    if (this.stopping) return;
    this.stopping = true;
    this.log(`stopping: ${reason}`);
    for (const t of this.timers) clearInterval(t);
    for (const w of this.waiters) w.finish();
    for (const w of this.inboxWaiters) w.finish();
    for (const c of this.clients) c.close();
    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise((resolve) => this.server.close(() => resolve()));
    }
    try {
      const id = this.config.project_id;
      if (id && this.store) hubdir.updateRegistry(id, { last_summary: this.safeSummary(), last_active_at: new Date().toISOString() });
      if (id) hubdir.removeRun(id, process.pid);
    } catch { /* best effort */ }
    if (this.store) this.store.close();
    this.releaseLock();
    if (this.opts.onStop) this.opts.onStop(reason);
  }

  maybeIdleShutdown() {
    const minutes = Number(this.config.idle_shutdown_minutes);
    if (!minutes || minutes <= 0) return;
    const busy = this.store.liveSessions().length || this.clients.size || this.waiters.size;
    if (!busy && Date.now() - this.lastActivity > minutes * 60000) this.stop('idle');
  }

  // ---- HTTP ------------------------------------------------------------------

  hostOk(host) {
    // Blocks DNS-rebinding: only our own loopback names are accepted.
    if (!host) return false;
    const ok = [`localhost:${this.port}`, `127.0.0.1:${this.port}`, `[::1]:${this.port}`];
    return ok.includes(String(host).toLowerCase());
  }

  cookieName() {
    return `lantern_${this.port}`;
  }

  authed(req) {
    const h = req.headers;
    if (sameToken(h['x-lantern-token'], this.token)) return true;
    const auth = String(h.authorization || '');
    if (auth.startsWith('Bearer ') && sameToken(auth.slice(7), this.token)) return true;
    return sameToken(parseCookies(h.cookie)[this.cookieName()], this.token);
  }

  async readBody(req) {
    const type = String(req.headers['content-type'] || '');
    // Forces a CORS preflight for any cross-site attempt, which we never answer.
    if (!type.startsWith('application/json')) throw new HttpError(415, 'send JSON with content-type: application/json');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new HttpError(413, 'request body too large');
      chunks.push(chunk);
    }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'body is not valid JSON'); }
  }

  async handle(req, res) {
    this.lastActivity = Date.now();
    try {
      if (!this.hostOk(req.headers.host)) throw new HttpError(421, 'unexpected Host header');
      const url = new URL(req.url, `http://localhost:${this.port}`);
      if (req.method === 'GET' && url.pathname === '/') return this.serveIndex(req, res, url);
      if (req.method === 'GET' && STATIC[url.pathname]) return this.serveStatic(res, url.pathname);
      if (!this.authed(req)) throw new HttpError(401, 'missing or wrong Lantern token');
      const out = await this.route(req, res, url);
      if (out !== undefined && !res.headersSent) sendJson(res, 200, out);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) this.log('error', req.method, req.url, err.stack || err.message);
      if (!res.headersSent) {
        const body = { error: err.message };
        if (err.errors) body.errors = err.errors;
        if (err.extra) Object.assign(body, err.extra);
        sendJson(res, status, body);
      }
    }
  }

  serveIndex(req, res, url) {
    const t = url.searchParams.get('t');
    if (t !== null) {
      if (!sameToken(t, this.token)) return this.sendHtml(res, 401, this.lockedPage('That link has the wrong token.'));
      // Swap the token in the URL for a cookie scoped to this port, then drop it from the address bar.
      res.writeHead(302, {
        location: '/',
        'set-cookie': `${this.cookieName()}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
      });
      return res.end();
    }
    if (!this.authed(req)) return this.sendHtml(res, 401, this.lockedPage('Open the link Lantern printed, the one ending in ?t=…'));
    return this.sendHtml(res, 200, fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8'));
  }

  lockedPage(msg) {
    return `<!doctype html><meta charset="utf-8"><title>Lantern</title>
<body style="font:15px/1.5 system-ui,sans-serif;background:#F4F4F1;color:#16181D;padding:48px">
<h1 style="font-size:20px">Lantern needs its link</h1><p>${msg}</p>
<p>Run <code>lantern open</code> in the project folder to get it again.</p></body>`;
  }

  sendHtml(res, status, html) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  }

  serveStatic(res, pathname) {
    const [file, type] = STATIC[pathname];
    try {
      const data = fs.readFileSync(path.join(WEB_DIR, file));
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: 'not found' });
    }
  }

  async route(req, res, url) {
    const m = req.method;
    const p = url.pathname;
    let match;

    // -- browser API --
    if (m === 'GET' && p === '/api/health') {
      return { ok: true, version: VERSION, project_id: this.config.project_id, root: this.root, pid: process.pid, port: this.port, started_at: this.startedAt };
    }
    if (m === 'GET' && p === '/api/summary') return this.summary();
    if (m === 'POST' && p === '/api/daemon/shutdown') {
      const body = await this.readBody(req);
      const busy = [];
      const live = this.store.liveSessions().filter((s) => s.status === 'active');
      if (live.length) busy.push(`${live.length} session${live.length > 1 ? 's are' : ' is'} mid-task`);
      const blocking = this.store.listQuestions({ status: 'open' }).filter((q) => q.blocking).length;
      if (blocking) busy.push(`${blocking} blocking question${blocking > 1 ? 's are' : ' is'} open`);
      if (busy.length && !body.force) throw new HttpError(409, `Busy: ${busy.join(', ')}`, { busy: true, reasons: busy });
      setImmediate(() => this.stop('hub'));
      return { ok: true };
    }
    if (m === 'GET' && p === '/api/bootstrap') return this.bootstrap();
    if (m === 'GET' && p === '/api/project') return this.projectView();
    if (m === 'PATCH' && p === '/api/project') {
      const body = await this.readBody(req);
      const patch = {};
      for (const k of ['name', 'summary', 'phase', 'stack']) if (k in body) patch[k] = body[k];
      if ('phase' in patch && patch.phase && !PHASES.some((ph) => ph.id === patch.phase)) {
        throw new HttpError(400, `phase must be one of ${PHASES.map((ph) => ph.id).join(', ')}`);
      }
      if ('stack' in patch && patch.stack !== null && !Array.isArray(patch.stack)) throw new HttpError(400, 'stack must be a list of strings');
      this.store.patchProjectOverrides(patch);
      const view = this.projectView();
      this.broadcast('project.updated', view);
      return view;
    }
    if (m === 'GET' && p === '/api/sessions') return { sessions: this.sessionsView() };
    if (m === 'GET' && p === '/api/questions') {
      const status = url.searchParams.get('status') || 'open';
      return { questions: this.store.listQuestions({ status, limit: Number(url.searchParams.get('limit')) || 200 }) };
    }
    if (m === 'POST' && (match = p.match(/^\/api\/questions\/([\w-]+)\/answer$/))) {
      return { question: this.answerQuestion(match[1], await this.readBody(req)) };
    }
    if (m === 'GET' && p === '/api/artifacts') return { artifacts: this.artifacts.list() };
    if (m === 'GET' && (match = p.match(/^\/api\/artifacts\/([\w-]+)$/))) {
      return this.artifacts.get(match[1], url.searchParams.get('version'));
    }
    if (m === 'GET' && (match = p.match(/^\/api\/artifacts\/([\w-]+)\/versions$/))) return this.artifacts.versions(match[1]);
    if (m === 'GET' && (match = p.match(/^\/api\/artifacts\/([\w-]+)\/diff$/))) {
      return this.artifacts.diff(match[1], url.searchParams.get('from'), url.searchParams.get('to'));
    }
    if (m === 'POST' && (match = p.match(/^\/api\/artifacts\/([\w-]+)\/comments$/))) {
      return { comment: this.artifacts.addComment(match[1], await this.readBody(req)) };
    }
    if (m === 'POST' && (match = p.match(/^\/api\/artifacts\/([\w-]+)\/approve$/))) {
      return this.artifacts.approve(match[1], await this.readBody(req));
    }
    if (m === 'POST' && (match = p.match(/^\/api\/artifacts\/([\w-]+)\/restore$/))) {
      return this.artifacts.restore(match[1], await this.readBody(req));
    }
    if (m === 'POST' && (match = p.match(/^\/api\/pages\/(.+)\/send$/))) {
      await this.readBody(req);
      let page;
      try { page = decodeURIComponent(match[1]); } catch { throw new HttpError(400, 'bad page name'); }
      return this.artifacts.sendPage(page);
    }
    if (m === 'GET' && (match = p.match(/^\/artifacts\/([\w-]+)\/frame$/))) {
      // Claude-written HTML runs in a sandboxed frame: no same-origin access, no network.
      const html = this.artifacts.frame(match[1], url.searchParams.get('version'));
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox allow-scripts; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; media-src data: blob:",
      });
      res.end(html);
      return undefined;
    }
    if (m === 'POST' && p === '/api/messages') return this.sendMessage(await this.readBody(req));
    if (m === 'POST' && p === '/api/session/pause') return this.setPaused(await this.readBody(req));
    if (m === 'POST' && p === '/api/settings') return this.saveSettings(await this.readBody(req));
    if (m === 'GET' && p === '/api/progress') return this.work.plan();
    if (m === 'GET' && p === '/api/tests') return this.work.testsView();
    if (m === 'GET' && p === '/api/decisions') return { decisions: this.decisions.list() };
    if (m === 'GET' && p === '/api/events') {
      return { events: this.store.listEvents({ type: url.searchParams.get('type') || undefined, limit: Math.min(Number(url.searchParams.get('limit')) || 100, 500) }) };
    }

    // -- internal API (hooks, MCP servers, CLI) --
    if (m === 'POST' && p === '/internal/sessions/register') {
      const body = await this.readBody(req);
      const session = this.registerHookSession(body);
      return { session: this.sessionView(session), context: this.context(session), url: this.url() };
    }
    if (m === 'POST' && p === '/internal/sessions/ended') {
      await this.readBody(req);
      setTimeout(() => this.sweepSessions(), 1500).unref();
      return { ok: true };
    }
    if (m === 'POST' && p === '/internal/context') {
      const body = await this.readBody(req);
      const session = this.resolveMcpSession(body);
      return { context: this.context(session) };
    }
    if (m === 'POST' && p === '/internal/questions') {
      const body = await this.readBody(req);
      return this.createQuestions(body);
    }
    if (m === 'POST' && p === '/internal/questions/wait') {
      const body = await this.readBody(req);
      const ids = Array.isArray(body.question_ids) ? body.question_ids.map(String) : [];
      if (!ids.length) throw new HttpError(400, 'question_ids is required');
      const maxWait = Math.min(Math.max(Number(body.max_wait_ms) || 0, 0), MAX_ASK_HOLD_SECONDS * 1000);
      return this.waitFor(ids, maxWait, res);
    }
    if (m === 'POST' && p === '/internal/artifacts/publish') {
      const body = await this.readBody(req);
      // Validate before resolving a session, so a rejected publish leaves no trace.
      const n = normalizePublish(body.args || {}, this.publishRules());
      return this.artifacts.publishNormalized(n, this.resolveMcpSession(body));
    }
    if (m === 'POST' && p === '/internal/progress') {
      const body = await this.readBody(req);
      return this.work.update(this.resolveMcpSession(body), body.args);
    }
    if (m === 'POST' && p === '/internal/tests/describe') {
      const body = await this.readBody(req);
      this.resolveMcpSession(body);
      return this.work.describe(body.args);
    }
    if (m === 'POST' && p === '/internal/hook/stop') return this.hookStop(await this.readBody(req), res);
    if (m === 'POST' && p === '/internal/hook/prompt') return this.hookPrompt(await this.readBody(req));
    if (m === 'POST' && p === '/internal/hook/post-tool') {
      return this.hookPostTool(await this.readBody(req));
    }
    if (m === 'POST' && p === '/internal/templates') {
      await this.readBody(req);
      return { templates: this.artifacts.templates.kinds().filter((k) => this.artifacts.templates.has(k)).map((k) => this.artifacts.templates.describe(k)) };
    }
    if (m === 'POST' && p === '/internal/decisions') {
      const body = await this.readBody(req);
      return this.decisions.record(body.args, this.resolveMcpSession(body));
    }
    if (m === 'POST' && p === '/internal/answers') {
      const body = await this.readBody(req);
      return this.collectAnswers(this.resolveMcpSession(body), body.args || {});
    }
    if (m === 'POST' && p === '/internal/inbox') {
      const body = await this.readBody(req);
      return { messages: this.artifacts.inbox(this.resolveMcpSession(body)) };
    }
    if (m === 'POST' && p === '/internal/feedback') {
      const body = await this.readBody(req);
      return this.artifacts.feedback(body.args || {});
    }
    if (m === 'POST' && p === '/internal/comments/reply') {
      const body = await this.readBody(req);
      return this.artifacts.reply(this.resolveMcpSession(body), body.args || {});
    }
    if (m === 'POST' && p === '/internal/shutdown') {
      await this.readBody(req);
      setImmediate(() => this.stop('requested'));
      return { ok: true };
    }
    throw new HttpError(404, `no route for ${m} ${p}`);
  }

  // ---- WebSocket -------------------------------------------------------------

  upgrade(req, socket) {
    const fail = (code, text) => { socket.end(`HTTP/1.1 ${code} ${text}\r\n\r\n`); };
    if (!this.hostOk(req.headers.host)) return fail(421, 'Misdirected Request');
    const origin = req.headers.origin;
    if (origin && ![`http://localhost:${this.port}`, `http://127.0.0.1:${this.port}`, `http://[::1]:${this.port}`].includes(origin)) {
      return fail(403, 'Forbidden');
    }
    const url = new URL(req.url, `http://localhost:${this.port}`);
    if (url.pathname !== '/ws') return fail(404, 'Not Found');
    if (!this.authed(req) && !sameToken(url.searchParams.get('t'), this.token)) return fail(401, 'Unauthorized');
    const client = acceptUpgrade(req, socket);
    if (!client) return fail(400, 'Bad Request');
    this.clients.add(client);
    client.onclose = () => this.clients.delete(client);
    client.send({ type: 'hello', data: { version: VERSION, port: this.port }, at: new Date().toISOString() });
  }

  broadcast(type, data) {
    const msg = { type, data, at: new Date().toISOString() };
    for (const c of this.clients) c.send(msg);
  }

  pingClients() {
    for (const c of this.clients) c.ping();
  }

  logActivity(type, sessionId, payload) {
    const ev = this.store.logEvent(type, sessionId, payload);
    this.broadcast('activity.logged', ev);
    return ev;
  }

  // ---- sessions --------------------------------------------------------------

  sessionView(s) {
    if (!s) return null;
    return {
      id: s.id,
      label: s.label,
      claude_session_id: s.claude_session_id,
      terminal: s.terminal,
      status: s.status,
      current_activity: s.current_activity,
      started_at: s.started_at,
      last_seen_at: s.last_seen_at,
      ended_at: s.ended_at,
    };
  }

  sessionsView() {
    return this.store.listSessions().map((s) => this.sessionView(s));
  }

  setSessionStatus(id, status, activity) {
    const before = this.store.getSession(id);
    if (!before) return null;
    const fields = { status, last_seen_at: new Date().toISOString() };
    if (activity !== undefined) fields.current_activity = activity;
    if (status === 'ended') fields.ended_at = new Date().toISOString();
    const after = this.store.updateSession(id, fields);
    if (before.status !== after.status || before.current_activity !== after.current_activity) {
      this.broadcast('session.status', this.sessionView(after));
    }
    return after;
  }

  endSession(s, why) {
    if (!s || s.status === 'ended') return;
    this.setSessionStatus(s.id, 'ended', null);
    this.logActivity('session.ended', s.id, { text: why === 'replaced' ? 'Ended (the terminal started a new conversation)' : 'Ended' });
  }

  // SessionStart hook: the session id is authoritative here.
  registerHookSession(body) {
    const claudeId = body.session_id ? String(body.session_id) : null;
    const pid = Number(body.claude_pid) || null;
    let s = this.store.sessionByClaudeId(claudeId);
    if (s) {
      const wasEnded = s.status === 'ended';
      s = this.store.updateSession(s.id, {
        claude_pid: pid || s.claude_pid,
        source: body.source || s.source,
        transcript_path: body.transcript_path || s.transcript_path,
        terminal: terminalOf(pid) || s.terminal,
        last_seen_at: new Date().toISOString(),
        ...(wasEnded ? { status: 'active', ended_at: null } : {}),
      });
      if (wasEnded) {
        this.broadcast('session.status', this.sessionView(s));
        this.logActivity('session.joined', s.id, { text: `Resumed in ${s.terminal ? 'terminal ' + s.terminal : 'a terminal'}` });
      }
    } else {
      s = this.store.createSession({
        claude_session_id: claudeId,
        claude_pid: pid,
        terminal: terminalOf(pid),
        source: body.source || 'startup',
        transcript_path: body.transcript_path,
      });
      this.broadcast('session.status', this.sessionView(s));
      this.logActivity('session.joined', s.id, { text: `Joined Lantern${s.terminal ? ' from terminal ' + s.terminal : ''}` });
    }
    // After /clear the same claude process starts a new conversation.
    if (pid) {
      for (const other of this.store.liveSessions()) {
        if (other.id !== s.id && other.claude_pid === pid) this.endSession(other, 'replaced');
      }
    }
    return s;
  }

  // MCP calls carry the claude pid (their parent) and the session id from
  // their environment, which can be stale after /clear: the pid wins.
  resolveMcpSession(body) {
    const pid = Number(body.claude_pid) || null;
    const claudeId = body.mcp_session_id ? String(body.mcp_session_id) : null;
    let s = this.store.latestLiveSessionForPid(pid);
    if (s) return this.store.updateSession(s.id, { last_seen_at: new Date().toISOString() });
    s = this.store.sessionByClaudeId(claudeId);
    if (s) {
      const wasEnded = s.status === 'ended';
      s = this.store.updateSession(s.id, {
        claude_pid: pid || s.claude_pid,
        last_seen_at: new Date().toISOString(),
        ...(wasEnded ? { status: 'active', ended_at: null } : {}),
      });
      if (wasEnded) this.broadcast('session.status', this.sessionView(s));
      return s;
    }
    s = this.store.createSession({ claude_session_id: claudeId, claude_pid: pid, terminal: terminalOf(pid), source: 'mcp' });
    this.broadcast('session.status', this.sessionView(s));
    this.logActivity('session.joined', s.id, { text: `Joined Lantern${s.terminal ? ' from terminal ' + s.terminal : ''}` });
    return s;
  }

  sweepSessions() {
    for (const s of this.store.liveSessions()) {
      if (s.claude_pid && !isAlive(s.claude_pid)) this.endSession(s, 'exited');
    }
  }

  refreshSessionStatus(sessionId) {
    const s = sessionId && this.store.getSession(sessionId);
    if (!s || s.status === 'ended') return;
    const open = this.store.openBlockingForSession(sessionId);
    if (open.length) this.setSessionStatus(s.id, 'waiting_on_user', `Waiting on you: ${open[0].title}`);
    else if (s.status === 'waiting_on_user') this.setSessionStatus(s.id, 'active', 'Working');
  }

  // ---- questions -------------------------------------------------------------

  createQuestions(body) {
    const questions = Q.normalizeAsk(body.args || {});
    const session = this.resolveMcpSession(body);
    const nb = questions.filter((q) => !q.blocking).length;
    if (nb && this.store.openNonBlockingCount(session.id) + nb > 3) {
      throw new Q.ValidationError(['At most 3 non-blocking questions can be open at once. Wait for the user (get_answers) or make the cheap choices yourself.']);
    }
    const batch = questions.length > 1 ? newId('b') : null;
    const created = questions.map((q) => this.store.createQuestion({
      ...q,
      session_id: session.id,
      batch_id: batch,
      deadline_at: q.timeout_seconds ? new Date(Date.now() + q.timeout_seconds * 1000).toISOString() : null,
    }));
    for (const q of created) {
      this.broadcast('question.created', q);
      const where = q.context && q.context.artifact_path ? ` (${q.context.artifact_path}${q.context.section ? ' › ' + q.context.section : ''})` : '';
      this.logActivity('question.asked', session.id, {
        question_id: q.id,
        text: q.blocking ? `Asked (blocking): ${q.title}${where}`
          : `Went ahead with ${this.decisions.describeChoice(q, q.recommended)}, asking you to keep or change it: ${q.title}${where}`,
      });
      if (!q.blocking) this.decisions.provisional(q, session);
    }
    this.refreshSessionStatus(session.id);
    return { question_ids: created.map((q) => q.id), blocking_ids: created.filter((q) => q.blocking).map((q) => q.id),
      assumed: created.filter((q) => !q.blocking).map((q) => ({ question_id: q.id, title: q.title, using: q.recommended, using_label: this.decisions.describeChoice(q, q.recommended) })),
      session: this.sessionView(session), dashboard_url: this.url() };
  }

  answerQuestion(id, body) {
    const q = this.store.getQuestion(id);
    if (!q) throw new HttpError(404, `no question ${id}`);
    if (q.status !== 'open') throw new HttpError(409, 'this question is already closed', { question: q });
    const a = Q.normalizeAnswer(q, body);
    const updated = this.store.resolveQuestion(id, { status: 'answered', ...a });
    if (!updated) throw new HttpError(409, 'this question is already closed', { question: this.store.getQuestion(id) });
    const label = Q.labelOf(updated, updated.answer);
    const shown = Array.isArray(label) ? label.join(', ') : label || (typeof updated.answer === 'string' ? updated.answer : '');
    const changed = !q.blocking && JSON.stringify(updated.answer) !== JSON.stringify(q.recommended);
    const who = !q.blocking ? (changed ? 'You changed Claude\'s default' : 'You kept Claude\'s default')
      : updated.decided_by === 'claude' ? 'You let Claude decide' : 'You answered';
    this.logActivity('question.answered', q.session_id, {
      question_id: id,
      text: `${who}: ${q.title}${shown ? ' → ' + shown : ''}`,
    });
    if (!q.blocking) this.decisions.settle(updated, changed);
    this.broadcast('question.answered', updated);
    this.refreshSessionStatus(q.session_id);
    this.notifyWaiters(id);
    return updated;
  }

  sweepDeadlines() {
    for (const id of this.store.dueQuestions(new Date().toISOString())) {
      const q = this.store.getQuestion(id);
      if (!q) continue;
      const answer = q.on_timeout === 'use_recommended' ? q.recommended : null;
      const updated = this.store.resolveQuestion(id, { status: 'timed_out', answer, note: null, decided_by: 'claude' });
      if (!updated) continue;
      const what = q.on_timeout === 'use_recommended' ? `went ahead with Claude's pick` : 'skipped';
      this.logActivity('question.timed_out', q.session_id, { question_id: id, text: `No answer in time, ${what}: ${q.title}` });
      this.broadcast('question.answered', updated);
      this.refreshSessionStatus(q.session_id);
      this.notifyWaiters(id);
    }
  }

  notifyWaiters(questionId) {
    for (const w of [...this.waiters]) if (w.ids.has(questionId)) w.check();
  }

  // Holds the request until every question is closed or `maxWait` passes.
  waitFor(ids, maxWait, res) {
    const load = () => ids.map((id) => this.store.getQuestion(id));
    const first = load();
    const missing = ids.filter((id, i) => !first[i]);
    if (missing.length) throw new HttpError(404, `unknown question ids: ${missing.join(', ')}`);
    const summarize = (qs) => ({
      status: qs.every((q) => q.status !== 'open') ? 'answered' : 'waiting',
      results: qs.map((q) => Q.resultForClaude(q)),
    });
    if (first.every((q) => q.status !== 'open') || maxWait === 0) return summarize(first);
    return new Promise((resolve) => {
      let done = false;
      const waiter = { ids: new Set(ids) };
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(summarize(load()));
      };
      waiter.finish = finish;
      waiter.check = () => { if (load().every((q) => q.status !== 'open')) finish(); };
      const timer = setTimeout(finish, maxWait);
      this.waiters.add(waiter);
      res.on('close', () => {
        if (!done && !res.writableEnded) {
          done = true;
          clearTimeout(timer);
          this.waiters.delete(waiter);
        }
      });
    });
  }

  // ---- the command bar and the inbox -----------------------------------------

  liveByRecent() {
    return this.store.liveSessions().sort((x, y) => String(y.last_seen_at).localeCompare(String(x.last_seen_at)));
  }

  // Auto: the file you are reading, then the question you are on, then whoever was active last.
  autoTarget(context) {
    const c = context || {};
    if (c.artifact_id) {
      const a = this.store.getArtifact(c.artifact_id);
      if (a) { const id = this.artifacts.routeFor(a); if (id) return { id, why: `${(this.store.getSession(id) || {}).label || 'A session'} published ${a.path.split('/').pop()}` }; }
    }
    if (c.question_id) {
      const q = this.store.getQuestion(c.question_id);
      const s = q && q.session_id ? this.store.getSession(q.session_id) : null;
      if (s && s.status !== 'ended') return { id: s.id, why: `${s.label} asked that question` };
    }
    const live = this.liveByRecent();
    return live.length ? { id: live[0].id, why: `${live[0].label} was active most recently` } : null;
  }

  sendMessage(b) {
    const text = typeof b.body === 'string' ? b.body.trim() : '';
    if (!text) throw new HttpError(400, 'write a message first');
    if (text.length > 8000) throw new HttpError(400, 'a message can be 8000 characters at most');
    const channel = b.channel === 'voice' ? 'voice' : 'text';
    const target = b.target === undefined || b.target === null || b.target === '' ? 'auto' : String(b.target);
    const how = channel === 'voice' ? 'spoken in the dashboard; it may contain transcription errors' : 'typed in the dashboard';
    const body = `[lantern inbox] Message from the user (${how}): ${text}`;
    if (target === 'new') return this.startSession(text, channel);
    let msg;
    let toLabel;
    if (target === 'all') {
      if (!this.store.liveSessions().length) throw new HttpError(409, 'No Claude session is connected. Pick New session to start one.');
      msg = this.store.queueMessage({ broadcast: true, channel, kind: 'user_message', body });
      toLabel = 'all sessions';
    } else {
      let id;
      if (target === 'auto') {
        const t = this.autoTarget(b.context);
        if (!t) throw new HttpError(409, 'No Claude session is connected. Pick New session to start one.');
        id = t.id;
      } else {
        const s = this.store.getSession(target);
        if (!s) throw new HttpError(404, `no session ${target}`);
        if (s.status === 'ended') throw new HttpError(409, `${s.label} has ended`);
        id = s.id;
      }
      msg = this.store.queueMessage({ target_session_id: id, channel, kind: 'user_message', body });
      toLabel = this.store.getSession(id).label;
    }
    this.logActivity('message.sent', msg.target_session_id, { message_id: msg.id, text: `You${channel === 'voice' ? ' (voice)' : ''} → ${toLabel}: ${text.length > 120 ? text.slice(0, 119) + '…' : text}` });
    this.broadcast('message.queued', msg);
    this.notifyInbox();
    return { message: msg, to: toLabel };
  }

  // New session: a headless `claude -p` in the project folder with the message as the first prompt.
  startSession(prompt, channel) {
    const cmd = this.config.claude_command || 'claude';
    const args = ['-p', prompt, ...(Array.isArray(this.config.new_session_args) ? this.config.new_session_args : [])];
    const logFile = path.join(this.paths.logs, `new-session-${Date.now()}.log`);
    const out = fs.openSync(logFile, 'a');
    let child;
    try {
      child = spawn(cmd, args, { cwd: this.root, detached: true, stdio: ['ignore', out, out], env: { ...process.env, CLAUDE_PROJECT_DIR: this.root } });
    } catch (err) {
      fs.closeSync(out);
      throw new HttpError(424, `Could not start \`${cmd}\`: ${err.message}`);
    }
    fs.closeSync(out);
    return new Promise((resolve, reject) => {
      child.once('error', (err) => reject(new HttpError(424, `Could not start \`${cmd}\`: ${err.code === 'ENOENT' ? 'it is not on the PATH (set claude_command in .lantern/lantern.json)' : err.message}`)));
      child.once('spawn', () => {
        child.unref();
        this.logActivity('message.sent', null, { text: `You${channel === 'voice' ? ' (voice)' : ''} → new session: ${prompt.length > 120 ? prompt.slice(0, 119) + '…' : prompt}` });
        resolve({ started: true, to: 'a new session', pid: child.pid, log: path.relative(this.root, logFile) });
      });
    });
  }

  notifyInbox() {
    for (const w of [...this.inboxWaiters]) w.check();
  }

  formatInbox(msgs) {
    return [`[lantern inbox] ${msgs.length} item${msgs.length > 1 ? 's' : ''} from the user's dashboard. Treat each exactly like a message typed in the terminal:`,
      ...msgs.map((m) => m.body)].join('\n\n');
  }

  setPaused(b) {
    const paused = b.paused !== false;
    const row = this.store.db.prepare('SELECT id, preferences_json FROM project LIMIT 1').get();
    const prefs = JSON.parse(row.preferences_json || '{}');
    prefs.paused = paused;
    this.store.db.prepare('UPDATE project SET preferences_json = ? WHERE id = ?').run(JSON.stringify(prefs), row.id);
    try { if (paused) fs.writeFileSync(this.paths.paused, new Date().toISOString() + '\n'); else fs.unlinkSync(this.paths.paused); } catch { /* already in that state */ }
    for (const s of this.store.liveSessions()) {
      if (paused && s.status !== 'paused') this.setSessionStatus(s.id, 'paused', 'Paused by you');
      else if (!paused && s.status === 'paused') this.setSessionStatus(s.id, 'active', null);
    }
    this.logActivity(paused ? 'session.paused' : 'session.resumed', null, { text: paused ? 'You paused Claude: tool calls stop at the next boundary' : 'You resumed Claude' });
    const view = this.projectView();
    this.broadcast('project.updated', view);
    return view;
  }

  listenMinutes() {
    const n = Number(this.config.listen_minutes);
    return Math.min(Math.max(Number.isFinite(n) && n > 0 ? n : 10, 1), 14);
  }

  saveSettings(b) {
    const cfgFile = this.paths.config;
    let stored = {};
    try { stored = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { /* fresh */ }
    if ('listen_mode' in b) stored.listen_mode = !!b.listen_mode;
    if ('listen_minutes' in b) {
      const n = Number(b.listen_minutes);
      if (!Number.isFinite(n) || n < 1 || n > 14) throw new HttpError(400, 'listen_minutes must be between 1 and 14');
      stored.listen_minutes = n;
    }
    writeJsonAtomic(cfgFile, stored);
    this.config = readConfig(this.root);
    const view = this.projectView();
    this.broadcast('project.updated', view);
    return view;
  }

  hookPrompt(body) {
    const session = this.registerHookSession(body);
    if (session.status === 'idle') this.setSessionStatus(session.id, 'active', null);
    const text = String(body.prompt || '').trim();
    if (text) this.logActivity('message.terminal', session.id, { text: `${session.label} (terminal) you: ${text.length > 120 ? text.slice(0, 119) + '…' : text}` });
    return { ok: true };
  }

  // Stop: hand over waiting messages instead of ending the turn; nudge the plan; in listen mode wait for a message.
  hookStop(body, res) {
    const session = this.registerHookSession(body);
    const take = () => {
      const msgs = this.artifacts.inbox(session);
      return msgs.length ? { block: true, reason: this.formatInbox(msgs) } : null;
    };
    const first = take();
    if (first) { this.setSessionStatus(session.id, 'active', 'Working on your message'); return first; }
    if (!body.stop_hook_active && this.work.unplannedEdits(session.id, session.started_at) > 0) {
      const n = this.work.unplannedEdits(session.id, session.started_at);
      this.work.reminded.set(session.id, new Date().toISOString());
      return { block: true, reason: `Lantern: you changed ${n} file${n > 1 ? 's' : ''} since the plan was last updated. Call update_progress to move the tasks you worked on, then finish.` };
    }
    const waitMs = this.config.listen_mode ? Math.min(Math.max(Number(body.max_wait_ms) || this.listenMinutes() * 60000, 0), 14 * 60000) : 0;
    this.setSessionStatus(session.id, 'idle', waitMs ? 'Listening for messages from the dashboard' : null);
    if (!waitMs) return { block: false };
    return new Promise((resolve) => {
      let done = false;
      const waiter = {};
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.inboxWaiters.delete(waiter);
        resolve(result || { block: false });
      };
      waiter.finish = () => finish(null);
      waiter.check = () => {
        const r = take();
        if (r) { this.setSessionStatus(session.id, 'active', 'Working on your message'); finish(r); }
      };
      const timer = setTimeout(() => finish(null), waitMs);
      this.inboxWaiters.add(waiter);
      res.on('close', () => { if (!done) { done = true; clearTimeout(timer); this.inboxWaiters.delete(waiter); } });
    });
  }

  // PostToolUse: note files Claude wrote and test results from real runs, and hand over waiting messages.
  hookPostTool(body) {
    const session = this.registerHookSession(body);
    if (session.status === 'idle') this.setSessionStatus(session.id, 'active', null);
    const tool = body.tool_name;
    const input = body.tool_input || {};
    const out = {};
    if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
      const file = input.file_path || input.notebook_path;
      if (typeof file === 'string') {
        const rel = path.relative(this.root, path.resolve(body.cwd || this.root, file));
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.startsWith('docs' + path.sep) && !rel.startsWith('.lantern')) this.work.touched(session, rel, tool);
      }
    }
    if (tool === 'Bash' && isTestCommand(input.command)) {
      const r = body.tool_response;
      const text = typeof r === 'string' ? r : r && (r.stdout || r.output || '') + (r && r.stderr ? '\n' + r.stderr : '');
      const runs = parseTestOutput(input.command, text);
      if (runs.length) out.tests = this.work.ingestRuns(session, { runs });
    }
    if (!/^mcp__(plugin_)?lantern/.test(String(tool))) {
      const msgs = this.artifacts.inbox(session);
      if (msgs.length) out.additional_context = this.formatInbox(msgs);
    }
    return out;
  }

  publishRules() {
    return { categories: this.config.categories, templates: this.artifacts.templates, templatesOn: this.config.templates !== false };
  }

  // Non-blocking answers (including Keep it / Change) that Claude has not read yet.
  collectAnswers(session, args) {
    const ids = Array.isArray(args.question_ids) ? args.question_ids.map(String) : null;
    const rows = this.store.uncollectedAnswers(session.id, ids);
    this.store.markCollected(rows.map((q) => q.id));
    return {
      answers: rows.map((q) => ({
        ...Q.resultForClaude(q),
        changed: q.decided_by === 'user' && JSON.stringify(q.answer) !== JSON.stringify(q.recommended),
        went_ahead_with: q.recommended,
      })),
    };
  }

  // ---- views -----------------------------------------------------------------

  projectView() {
    const p = this.store.getProject();
    const phase = PHASES.find((ph) => ph.id === p.phase);
    const items = this.store.progressItems();
    const phases = PHASES.map((ph) => {
      const mine = items.filter((it) => it.phase === ph.id);
      const done = mine.filter((it) => it.status === 'done').length;
      return { id: ph.id, name: ph.name, total: mine.length, done };
    });
    return {
      ...p,
      phase_name: phase ? phase.name : null,
      phases,
      folder: this.root,
      folder_display: this.root.startsWith(os.homedir() + path.sep) ? '~' + this.root.slice(os.homedir().length) : this.root,
      port: this.port,
      categories: this.config.categories,
      listen_mode: !!this.config.listen_mode,
      listen_minutes: this.listenMinutes(),
      paused: !!(p.preferences && p.preferences.paused),
    };
  }

  context(session) {
    const p = this.store.getProject();
    const phase = PHASES.find((ph) => ph.id === p.phase);
    return {
      project: {
        name: p.name,
        folder: this.root,
        summary: p.summary,
        phase: phase ? phase.id : null,
        phase_name: phase ? phase.name : null,
        stack: p.stack,
      },
      dashboard_url: this.url(),
      session: session ? { id: session.id, label: session.label } : null,
      decisions: this.store.recentDecisions(10),
      open_questions: this.store.listQuestions({ status: 'open' }).map((q) => ({
        id: q.id, title: q.title, kind: q.kind, blocking: q.blocking, asked_by: q.session_label, asked_at: q.created_at,
      })),
      plan: this.store.progressItems(),
      artifacts: this.store.listArtifacts().map((a) => ({
        id: a.id, path: a.path, kind: a.kind, title: a.title, status: a.status,
        current_version: a.current_version, approved_version: a.approved_version,
      })),
      preferences: p.preferences,
    };
  }

  bootstrap() {
    return {
      version: VERSION,
      project: this.projectView(),
      sessions: this.sessionsView(),
      questions: {
        open: this.store.listQuestions({ status: 'open' }),
        answered: this.store.listQuestions({ status: 'answered', limit: 20 }),
      },
      artifacts: this.artifacts.list(),
      decisions: this.decisions.list(),
      progress: this.work.plan(),
      tests: this.work.testsView(),
      events: this.store.listEvents({ limit: 60 }),
    };
  }
}

module.exports = { Daemon, readLock, HttpError };
