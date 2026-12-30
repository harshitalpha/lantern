'use strict';
// Layer 4: hooks are scripts that read JSON on stdin. Feed them the payload
// Claude Code sends and check what they print and what they create.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpProject, runCli, stopDaemonIn } = require('./helpers');
const { ensureSetup, readToken } = require('../src/paths');
const { findDaemon, call } = require('../src/client');

const payload = (root, extra = {}) => ({
  session_id: 'b3b1c3a2-1111-4f00-9c00-000000000001',
  transcript_path: path.join(root, 'transcript.jsonl'),
  cwd: root,
  hook_event_name: 'SessionStart',
  source: 'startup',
  ...extra,
});

const hook = (root, input, args = []) => runCli(['hook', 'session-start', '--source', 'plugin', ...args], {
  cwd: root, input, env: { CLAUDE_PROJECT_DIR: root },
});

test('SessionStart in a folder without .lantern/: creates nothing, reminds Claude where questions go', async () => {
  const root = tmpProject();
  const r = await hook(root, payload(root));
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /ask_user/);
  assert.equal(out.systemMessage, undefined);
  assert.equal(fs.existsSync(path.join(root, '.lantern')), false, 'no .lantern/ until first real use');
});

test('SessionStart with .lantern-off prints nothing', async () => {
  const root = tmpProject();
  fs.writeFileSync(path.join(root, '.lantern-off'), 'off\n');
  const r = await hook(root, payload(root));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

test('global plugin hook stays quiet where the project committed its own setup', async () => {
  const root = tmpProject();
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { lantern: { command: 'lantern', args: ['mcp', '--source', 'project'] } } }));
  const r = await hook(root, payload(root));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  const own = await runCli(['hook', 'session-start', '--source', 'project'], { cwd: root, input: payload(root), env: { CLAUDE_PROJECT_DIR: root } });
  assert.match(JSON.parse(own.stdout).hookSpecificOutput.additionalContext, /ask_user/, 'the project copy still runs');
});

test('SessionStart in a Lantern project: starts the daemon, registers the session, injects context', async (t) => {
  const root = tmpProject('invoice-service');
  ensureSetup(root);
  t.after(() => stopDaemonIn(root));

  const r = await hook(root, payload(root));
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const token = readToken(root);
  assert.match(out.systemMessage, new RegExp(`^Lantern: http://localhost:\\d+/\\?t=${token} · Session A$`));
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /You are Session A/);
  assert.match(ctx, /Project: invoice-service/);
  assert.match(ctx, /never in terminal text/);

  const conn = await findDaemon(root);
  assert.ok(conn, 'daemon is running');
  const { sessions } = await call(conn, 'GET', '/api/sessions');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].claude_session_id, payload(root).session_id);

  // compact re-fires SessionStart with the same id: same session, no duplicate.
  const again = await hook(root, payload(root, { source: 'compact' }));
  assert.match(JSON.parse(again.stdout).systemMessage, /Session A$/);
  assert.equal((await call(conn, 'GET', '/api/sessions')).sessions.length, 1);

  // A second terminal gets Session B and the same daemon.
  const second = await hook(root, payload(root, { session_id: 'b3b1c3a2-2222-4f00-9c00-000000000002' }));
  assert.match(JSON.parse(second.stdout).systemMessage, /Session B$/);
  assert.equal((await findDaemon(root)).pid, conn.pid);
});

test('hook with empty or broken stdin still exits 0', async () => {
  const root = tmpProject();
  const r = await hook(root, 'not json');
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /ask_user/);
});
