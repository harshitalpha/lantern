'use strict';
// Lantern's stdio MCP server. Claude Code starts one per session; it is a thin
// client of the project's daemon, which holds all state.
//
// Lazy setup: nothing is created in a folder until Claude first asks a
// blocking question (later: publishes an artifact or updates the plan).

const readline = require('node:readline');
const path = require('node:path');
const { findRoot, isOff, isSetUp, ensureSetup, hasCommittedProjectSetup, projectPaths } = require('./paths');
const { readConfig, askHoldMs } = require('./config');
const { ensureDaemon, call } = require('./client');
const { TOOLS, SERVER_INSTRUCTIONS } = require('./tools');
const { VERSION } = require('./version');
const { normalizeAsk } = require('./questions');
const { normalizePublish } = require('./artifacts');
const { Templates } = require('./templates');

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PROGRESS_EVERY_MS = 20000;

class ToolError extends Error {
  constructor(message, errors) {
    super(message);
    this.errors = errors;
  }
}

class McpServer {
  constructor({ source = 'plugin', root, input = process.stdin, output = process.stdout, env = process.env } = {}) {
    this.source = source;
    this.env = env;
    this.root = root || findRoot(env.CLAUDE_PROJECT_DIR || process.cwd());
    this.input = input;
    this.output = output;
    this.inflight = new Map();
    this.conn = null;
  }

  start() {
    const rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch {
        this.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      this.handle(msg).catch((err) => this.log('handler error', err.stack || err.message));
    });
    rl.on('close', () => this.onClose());
  }

  log(...parts) {
    process.stderr.write(`[lantern-mcp] ${parts.join(' ')}\n`);
  }

  send(obj) {
    this.output.write(JSON.stringify(obj) + '\n');
  }

  respond(id, result) { this.send({ jsonrpc: '2.0', id, result }); }

  fail(id, code, message) { this.send({ jsonrpc: '2.0', id, error: { code, message } }); }

  // Quiet when Lantern is switched off here, or when this is the global plugin
  // copy and the project committed its own Lantern setup.
  quiet() {
    if (isOff(this.root)) return 'Lantern is off in this folder (.lantern-off). Ask in the terminal as usual.';
    if (this.source === 'plugin' && hasCommittedProjectSetup(this.root)) return 'This project has its own Lantern setup.';
    return null;
  }

  async handle(msg) {
    const isRequest = msg.id !== undefined && msg.id !== null;
    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params && msg.params.protocolVersion;
        this.respond(msg.id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'lantern', title: 'Lantern', version: VERSION },
          instructions: this.quiet() ? undefined : SERVER_INSTRUCTIONS,
        });
        return;
      }
      case 'notifications/initialized':
        return;
      case 'ping':
        if (isRequest) this.respond(msg.id, {});
        return;
      case 'tools/list':
        this.respond(msg.id, { tools: this.quiet() ? [] : TOOLS });
        return;
      case 'tools/call':
        return this.callTool(msg);
      case 'notifications/cancelled': {
        const job = this.inflight.get(msg.params && msg.params.requestId);
        if (job) job.abort();
        return;
      }
      default:
        if (isRequest) this.fail(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  async callTool(msg) {
    const params = msg.params || {};
    const name = params.name;
    const args = params.arguments || {};
    const controller = new AbortController();
    this.inflight.set(msg.id, controller);
    const ctx = { signal: controller.signal, progressToken: params._meta && params._meta.progressToken };
    try {
      const quiet = this.quiet();
      if (quiet) throw new ToolError(quiet);
      let result;
      if (name === 'get_project_context') result = await this.getProjectContext();
      else if (name === 'ask_user') result = await this.askUser(args, ctx);
      else if (name === 'wait_for_answer') result = await this.waitForAnswer(args, ctx);
      else if (name === 'publish_artifact') result = await this.publishArtifact(args, ctx);
      else if (name === 'check_inbox') result = await this.checkInbox();
      else if (name === 'get_feedback') result = await this.getFeedback(args);
      else if (name === 'reply_comment') result = await this.replyComment(args);
      else if (name === 'list_templates') result = this.listTemplates();
      else if (name === 'record_decision') result = await this.recordDecision(args, ctx);
      else if (name === 'get_answers') result = await this.getAnswers(args);
      else if (name === 'update_progress') result = await this.viaDaemon('/internal/progress', 'update_progress', args, true);
      else if (name === 'describe_tests') result = await this.viaDaemon('/internal/tests/describe', 'describe_tests', args, true);
      else throw new ToolError(`Unknown tool: ${name}`);
      if (controller.signal.aborted) return; // cancelled: the client expects no response
      this.respond(msg.id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      let text = err.message;
      if (err.errors && err.errors.length) text = `${err.message}\n- ${err.errors.join('\n- ')}`;
      if (!(err instanceof ToolError) && !err.status) text = `Lantern could not reach its daemon: ${err.message}`;
      this.respond(msg.id, { content: [{ type: 'text', text }], isError: true });
    } finally {
      this.inflight.delete(msg.id);
    }
  }

  sessionInfo() {
    return { mcp_session_id: this.env.CLAUDE_CODE_SESSION_ID || null, claude_pid: process.ppid };
  }

  async connection() {
    if (!this.conn) this.conn = await ensureDaemon(this.root);
    return this.conn;
  }

  // Retries once against a fresh daemon if the old one went away.
  async daemon(method, pathname, body, opts) {
    try {
      return await call(await this.connection(), method, pathname, body, opts);
    } catch (err) {
      if (err.status || (opts && opts.signal && opts.signal.aborted)) throw err;
      this.conn = null;
      return call(await this.connection(), method, pathname, body, opts);
    }
  }

  async getProjectContext() {
    if (!isSetUp(this.root)) {
      return {
        set_up: false,
        project: { name: path.basename(this.root), folder: this.root },
        message: 'Lantern is not set up in this folder yet; it sets itself up the first time you call ask_user. ' +
          'Ask the user every question through ask_user, never in terminal text.',
      };
    }
    const r = await this.daemon('POST', '/internal/context', this.sessionInfo());
    return { set_up: true, ...r.context };
  }

  async askUser(args, ctx) {
    // Validate before creating anything, so a malformed call leaves the folder clean.
    try { normalizeAsk(args); } catch (err) {
      throw new ToolError('ask_user was rejected; fix these and call it again:', err.errors || [err.message]);
    }
    ensureSetup(this.root);
    let created;
    try {
      created = await this.daemon('POST', '/internal/questions', { args, ...this.sessionInfo() }, { signal: ctx.signal });
    } catch (err) {
      if (err.status === 400) throw new ToolError('ask_user was rejected; fix these and call it again:', err.errors || [err.message]);
      throw err;
    }
    const assumed = created.assumed || [];
    const proceeding = assumed.length ? {
      non_blocking: assumed.map((a) => ({ question_id: a.question_id, title: a.title, going_ahead_with: a.using_label })),
      note: 'Go ahead with these defaults. Lantern recorded each as a provisional decision; the user can keep or change it. Call get_answers later to see their response.',
    } : null;
    if (!created.blocking_ids || !created.blocking_ids.length) return { status: 'proceeding', ...proceeding, dashboard_url: created.dashboard_url };
    const r = await this.wait(created.blocking_ids, ctx, created.dashboard_url);
    return proceeding ? { ...r, ...proceeding } : r;
  }

  templateRules(cfg) {
    return { categories: cfg.categories, templates: new Templates(projectPaths(this.root).templates), templatesOn: cfg.templates !== false };
  }

  listTemplates() {
    const t = new Templates(projectPaths(this.root).templates);
    return { templates: t.kinds().filter((k) => t.has(k)).map((k) => t.describe(k)) };
  }

  recordDecision(args) {
    // A decision needs a project to live in; recording one sets the folder up.
    ensureSetup(this.root);
    return this.daemon('POST', '/internal/decisions', { args, ...this.sessionInfo() }).catch((err) => {
      if (err.status === 400) throw new ToolError('record_decision was rejected; fix these and call it again:', err.errors || [err.message]);
      throw err;
    });
  }

  // Tools that just forward their arguments; some create the project on first use.
  async viaDaemon(pathname, tool, args, setUp) {
    if (setUp) ensureSetup(this.root);
    try {
      return await this.daemon('POST', pathname, { args, ...this.sessionInfo() });
    } catch (err) {
      if (err.status === 400) throw new ToolError(`${tool} was rejected; fix these and call it again:`, err.errors || [err.message]);
      throw err;
    }
  }

  async getAnswers(args) {
    if (!isSetUp(this.root)) return { answers: [], note: 'Nothing has been asked in this folder yet.' };
    const r = await this.daemon('POST', '/internal/answers', { args, ...this.sessionInfo() });
    return r.answers.length ? r : { answers: [], note: 'No new answers. Keep going with your defaults.' };
  }

  async publishArtifact(args, ctx) {
    const fix = 'publish_artifact was rejected; fix these and call it again:';
    // Validate before creating anything, so a malformed call leaves the folder clean.
    const rules = this.templateRules(readConfig(this.root));
    try { normalizePublish(args, rules); } catch (err) { throw new ToolError(fix, err.errors || [err.message]); }
    ensureSetup(this.root);
    try {
      return await this.daemon('POST', '/internal/artifacts/publish', { args, ...this.sessionInfo() }, { signal: ctx.signal });
    } catch (err) {
      if (err.status === 400) throw new ToolError(fix, err.errors || [err.message]);
      throw err;
    }
  }

  // Inbox, feedback and replies only mean something once a project exists.
  async onlyIfSetUp(fn) {
    if (!isSetUp(this.root)) throw new ToolError('Nothing has been published in this folder yet, so there is nothing from the dashboard.');
    try { return await fn(); } catch (err) {
      if (err.status && err.status < 500) throw new ToolError(err.message, err.errors);
      throw err;
    }
  }

  async checkInbox() {
    if (!isSetUp(this.root)) return { messages: [], note: 'Lantern is not set up in this folder yet; nothing is waiting.' };
    const r = await this.daemon('POST', '/internal/inbox', this.sessionInfo());
    return r.messages.length ? { messages: r.messages } : { messages: [], note: 'The inbox is empty.' };
  }

  getFeedback(args) {
    return this.onlyIfSetUp(() => this.daemon('POST', '/internal/feedback', { args, ...this.sessionInfo() }));
  }

  replyComment(args) {
    return this.onlyIfSetUp(() => this.daemon('POST', '/internal/comments/reply', { args, ...this.sessionInfo() }));
  }

  async waitForAnswer(args, ctx) {
    const ids = Array.isArray(args.question_ids) ? args.question_ids.map(String) : [];
    if (!ids.length) throw new ToolError('question_ids is required: pass the ids ask_user returned.');
    if (!isSetUp(this.root)) throw new ToolError('No Lantern project here, so there is nothing to wait for.');
    return this.wait(ids, ctx);
  }

  async wait(ids, ctx, url) {
    const holdMs = askHoldMs(readConfig(this.root));
    let progress = 0;
    const tick = ctx.progressToken !== undefined ? setInterval(() => {
      progress += 1;
      this.send({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: ctx.progressToken, progress, message: 'Waiting for the user to answer in the Lantern dashboard' },
      });
    }, PROGRESS_EVERY_MS) : null;
    try {
      const r = await this.daemon('POST', '/internal/questions/wait', { question_ids: ids, max_wait_ms: holdMs },
        { timeoutMs: holdMs + 15000, signal: ctx.signal });
      return formatWait(r, ids, url || (this.conn && this.conn.url));
    } catch (err) {
      if (err.status === 404) throw new ToolError(err.message);
      throw err;
    } finally {
      if (tick) clearInterval(tick);
    }
  }

  async onClose() {
    for (const job of this.inflight.values()) job.abort();
    if (this.conn) {
      try {
        await call(this.conn, 'POST', '/internal/sessions/ended', this.sessionInfo(), { timeoutMs: 1000 });
      } catch { /* daemon gone: nothing to tell */ }
    }
    if (this.onExit) this.onExit();
    else process.exit(0);
  }
}

function formatWait(r, ids, url) {
  if (r.status === 'answered') {
    return r.results.length === 1 ? r.results[0] : { status: 'answered', answers: r.results };
  }
  const out = {
    status: 'waiting',
    question_ids: ids,
    next_step: 'The user has not answered yet. Call wait_for_answer with these question_ids to keep waiting. ' +
      'Do not act on this decision and do not ask it in the terminal.',
  };
  const answered = r.results.filter((x) => x.status !== 'open');
  if (answered.length) out.answered_so_far = answered;
  if (url) out.dashboard_url = url;
  return out;
}

module.exports = { McpServer, formatWait, PROTOCOL_VERSIONS };
