'use strict';
// v4: the command bar's routing, message delivery through hooks, the Stop hook
// (hand-over, plan nudge, listen mode), pause, settings, and New session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tmpProject, startDaemon, runCli, sleep } = require('./helpers');
const { ensureSetup, projectPaths } = require('../src/paths');

const A = 'sess-a';
const B = 'sess-b';
const reg = (api, id) => api('POST', '/internal/sessions/register', { session_id: id, claude_pid: 0, source: 'startup' });
const hookIn = (root, event, input) => runCli(['hook', event, '--source', 'plugin'], { cwd: root, env: { CLAUDE_PROJECT_DIR: root }, input: { cwd: root, ...input } });
const pubArgs = { path: 'docs/n.md', kind: 'free', category: 'engineering', title: 'N', header: { summary: 'Notes.' }, reading_guide: { must_read: ['All'] }, body: '# N\n' };

test('the command bar: Auto, a named session, All, and the errors', async (t) => {
  const root = tmpProject('invoice-service');
  const { daemon, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  const inbox = async (who) => (await api('POST', '/internal/inbox', { mcp_session_id: who })).json.messages;
  const send = (body) => api('POST', '/api/messages', body);

  await t.test('with no session connected it says so instead of losing the message', async () => {
    const r = await send({ body: 'hello' });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /No Claude session is connected.*New session/);
  });

  await reg(api, A);
  await reg(api, B);
  const sa = daemon.store.sessionByClaudeId(A);
  const sb = daemon.store.sessionByClaudeId(B);

  await t.test('Auto: a file open in the viewer goes to the session that published it', async () => {
    const pub = await api('POST', '/internal/artifacts/publish', { args: pubArgs, mcp_session_id: A });
    daemon.store.updateSession(sb.id, { last_seen_at: new Date(Date.now() + 5000).toISOString() }); // B is the most recently active
    const r = await send({ body: 'group these separately', context: { artifact_id: pub.json.artifact_id } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.to, 'Session A');
    assert.deepEqual(await inbox(B), []);
    const got = await inbox(A);
    assert.equal(got.length, 1);
    assert.match(got[0].body, /^\[lantern inbox\] Message from the user \(typed in the dashboard\): group these separately/);
    assert.equal(got[0].channel, 'text');
  });

  await t.test('Auto: a question goes to its asker; otherwise the most recently active session', async () => {
    const q = await api('POST', '/internal/questions', { args: { title: 'Which DB?', options: ['pg', 'mysql'], recommended: 'pg' }, mcp_session_id: A });
    const r1 = await send({ body: 'about that question', context: { question_id: q.json.question_ids[0] } });
    assert.equal(r1.json.to, 'Session A');
    await inbox(A); // reading an inbox counts as activity, so B reads last to be the most recent
    await new Promise((r) => setTimeout(r, 15)); // timestamps are in ms: never tie
    await inbox(B);
    const r2 = await send({ body: 'anyone there?' });
    assert.equal(r2.json.to, 'Session B', 'B was active most recently');
    assert.equal((await inbox(B))[0].body.endsWith('anyone there?'), true);
    assert.deepEqual(await inbox(A), []);
  });

  await t.test('a named session, voice, All sessions, and refusals', async () => {
    const v = await send({ body: 'make it shorter', channel: 'voice', target: sa.id });
    assert.match((await inbox(A))[0].body, /spoken in the dashboard; it may contain transcription errors\): make it shorter/);
    assert.equal(v.json.message.channel, 'voice');
    const all = await send({ body: 'stand up in five', target: 'all' });
    assert.equal(all.json.to, 'all sessions');
    assert.equal((await inbox(A)).length, 1);
    assert.equal((await inbox(B)).length, 1, 'both got the broadcast');
    assert.equal((await send({ body: '   ' })).status, 400);
    assert.equal((await send({ body: 'x', target: 's_nope' })).status, 404);
    daemon.store.updateSession(sb.id, { status: 'ended' });
    assert.equal((await send({ body: 'x', target: sb.id })).status, 409);
    const events = (await api('GET', '/api/events?type=message')).json.events;
    assert.ok(events.some((e) => /You \(voice\) → Session A: make it shorter/.test(e.payload.text)));
  });
});

test('hooks deliver dashboard messages: PostToolUse mid-task, Stop at the end of a turn', async (t) => {
  const root = tmpProject();
  const { daemon, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  await reg(api, A);
  const send = (body) => api('POST', '/api/messages', { body, target: daemon.store.sessionByClaudeId(A).id });

  await t.test('PostToolUse adds the message as context on Claude\'s next step, exactly once', async () => {
    await send('use idempotency keys');
    const r = await hookIn(root, 'post-tool', { session_id: A, tool_name: 'Read', tool_input: { file_path: 'x' }, tool_response: {} });
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(out.hookSpecificOutput.additionalContext, /1 item from the user's dashboard.*use idempotency keys/s);
    assert.equal((await hookIn(root, 'post-tool', { session_id: A, tool_name: 'Read', tool_input: {}, tool_response: {} })).stdout, '', 'delivered once');
  });

  await t.test('Lantern\'s own tools do not drain the inbox (check_inbox does that)', async () => {
    await send('second');
    const r = await hookIn(root, 'post-tool', { session_id: A, tool_name: 'mcp__plugin_lantern_lantern__ask_user', tool_input: {}, tool_response: {} });
    assert.equal(r.stdout, '');
    assert.equal((await api('POST', '/internal/inbox', { mcp_session_id: A })).json.messages.length, 1);
  });

  await t.test('Stop blocks the stop and passes the message as the reason', async () => {
    await send('one more thing');
    const r = await hookIn(root, 'stop', { session_id: A, stop_hook_active: false });
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /one more thing/);
    const again = await hookIn(root, 'stop', { session_id: A, stop_hook_active: true });
    assert.equal(again.stdout, '', 'nothing left: the stop goes through');
    assert.equal(daemon.store.sessionByClaudeId(A).status, 'idle');
  });

  await t.test('a prompt typed in the terminal is logged and wakes an idle session', async () => {
    await hookIn(root, 'prompt', { session_id: A, prompt: 'also add a README' });
    assert.equal(daemon.store.sessionByClaudeId(A).status, 'active');
    const ev = (await api('GET', '/api/events?type=message.terminal')).json.events;
    assert.match(ev[0].payload.text, /Session A \(terminal\) you: also add a README/);
  });

  await t.test('Stop nudges about the plan after code edits, once', async () => {
    await hookIn(root, 'post-tool', { session_id: A, tool_name: 'Write', tool_input: { file_path: path.join(root, 'a.go') }, tool_response: {} });
    await hookIn(root, 'post-tool', { session_id: A, tool_name: 'Write', tool_input: { file_path: path.join(root, 'b.go') }, tool_response: {} });
    const out = JSON.parse((await hookIn(root, 'stop', { session_id: A, stop_hook_active: false })).stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /you changed 2 files since the plan was last updated.*update_progress/);
    assert.equal((await hookIn(root, 'stop', { session_id: A, stop_hook_active: false })).stdout, '', 'only asks once');
    await hookIn(root, 'post-tool', { session_id: A, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'c.go') }, tool_response: {} });
    await api('POST', '/internal/progress', { mcp_session_id: A, args: { phase: 'build', items: [{ title: 'c', status: 'done' }] } });
    assert.equal((await hookIn(root, 'stop', { session_id: A, stop_hook_active: false })).stdout, '', 'plan was updated: no nudge');
  });

  await t.test('hooks say nothing and never fail when Lantern is not set up or its daemon is down', async () => {
    const bare = tmpProject();
    for (const ev of ['stop', 'prompt', 'pre-tool', 'post-tool']) {
      const r = await hookIn(bare, ev, { session_id: A, tool_name: 'Bash', tool_input: { command: 'ls' }, prompt: 'x' });
      assert.equal(r.code, 0);
      assert.equal(r.stdout, '', ev);
    }
    const down = tmpProject();
    ensureSetup(down);
    for (const ev of ['stop', 'prompt', 'post-tool']) assert.equal((await hookIn(down, ev, { session_id: A, tool_name: 'Bash', tool_input: {}, prompt: 'x' })).stdout, '', ev);
  });
});

test('listen mode: the Stop hook waits, and a message typed in the browser returns it', async (t) => {
  const root = tmpProject();
  const { daemon, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  await reg(api, A);
  const sid = daemon.store.sessionByClaudeId(A).id;

  const off = await api('POST', '/internal/hook/stop', { session_id: A, max_wait_ms: 5000 });
  assert.deepEqual(off.json, { block: false }, 'off by default: returns at once');

  const s = await api('POST', '/api/settings', { listen_mode: true, listen_minutes: 5 });
  assert.equal(s.json.listen_mode, true);
  assert.equal(JSON.parse(fs.readFileSync(projectPaths(root).config, 'utf8')).listen_mode, true, 'persisted for the team and for restarts');
  assert.equal((await api('POST', '/api/settings', { listen_minutes: 99 })).status, 400);

  await t.test('a waiting Stop returns the message the moment it is sent', async () => {
    const started = Date.now();
    const waiting = api('POST', '/internal/hook/stop', { session_id: A, max_wait_ms: 8000 }, { timeoutMs: 12000 });
    await sleep(300);
    assert.equal(daemon.store.getSession(sid).status, 'idle');
    assert.equal(daemon.store.getSession(sid).current_activity, 'Listening for messages from the dashboard');
    await api('POST', '/api/messages', { body: 'wake up', target: sid });
    const r = await waiting;
    assert.equal(r.json.block, true);
    assert.match(r.json.reason, /wake up/);
    assert.ok(Date.now() - started < 3000, 'did not wait out the timer');
    assert.equal(daemon.store.getSession(sid).status, 'active');
  });

  await t.test('with nothing sent it lets the stop through after the wait', async () => {
    const r = await api('POST', '/internal/hook/stop', { session_id: A, max_wait_ms: 700 }, { timeoutMs: 5000 });
    assert.deepEqual(r.json, { block: false });
    assert.equal(daemon.store.getSession(sid).status, 'idle');
  });

  await t.test('the daemon forgets a Stop hook whose process went away', async () => {
    const http = require('node:http');
    const token = fs.readFileSync(projectPaths(root).token, 'utf8').trim();
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: daemon.port, method: 'POST', path: '/internal/hook/stop', headers: { 'x-lantern-token': token, 'content-type': 'application/json' } });
      req.on('error', resolve);
      req.end(JSON.stringify({ session_id: A, max_wait_ms: 60000 }));
      setTimeout(() => { req.destroy(); resolve(); }, 300);
    });
    await sleep(200);
    assert.equal(daemon.inboxWaiters.size, 0);
  });
});

test('pause stops tools at the next boundary and resume lifts it', async (t) => {
  const root = tmpProject();
  const { daemon, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  await reg(api, A);
  const pre = (tool_name, extra = {}) => hookIn(root, 'pre-tool', { session_id: A, tool_name, tool_input: { command: 'ls' }, ...extra });

  assert.equal((await pre('Bash')).stdout, '', 'not paused');
  const p = await api('POST', '/api/session/pause', { paused: true });
  assert.equal(p.json.paused, true);
  assert.ok(fs.existsSync(projectPaths(root).paused));
  assert.equal(daemon.store.sessionByClaudeId(A).status, 'paused');
  const denied = JSON.parse((await pre('Bash')).stdout);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /paused Claude in their Lantern dashboard/);
  assert.equal((await pre('mcp__plugin_lantern_lantern__check_inbox')).stdout, '', 'Claude can still read its inbox');
  assert.equal(JSON.parse((await pre('Write', { tool_input: { file_path: path.join(root, 'docs/a.md') } })).stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await api('GET', '/api/project')).json.paused, true);

  const r = await api('POST', '/api/session/pause', { paused: false });
  assert.equal(r.json.paused, false);
  assert.equal(fs.existsSync(projectPaths(root).paused), false);
  assert.equal(daemon.store.sessionByClaudeId(A).status, 'active');
  assert.equal((await pre('Bash')).stdout, '');
});

test('New session starts `claude -p` in the project folder with the message as the first prompt', async (t) => {
  const root = tmpProject('invoice-service');
  ensureSetup(root);
  const out = path.join(root, 'fake-claude-args.json');
  const fake = path.join(root, 'fake-claude.js');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), project: process.env.CLAUDE_PROJECT_DIR }));\n`, { mode: 0o755 });
  const cfgFile = projectPaths(root).config;
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, claude_command: fake, new_session_args: ['--model', 'sonnet'] }));
  const { daemon, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));

  const r = await api('POST', '/api/messages', { body: 'Review the API spec for gaps', target: 'new' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.started, true);
  const got = await (async () => { for (let i = 0; i < 50; i++) { if (fs.existsSync(out)) return JSON.parse(fs.readFileSync(out, 'utf8')); await sleep(100); } throw new Error('fake claude never ran'); })();
  assert.deepEqual(got.args, ['-p', 'Review the API spec for gaps', '--model', 'sonnet']);
  assert.equal(fs.realpathSync(got.cwd), fs.realpathSync(root));

  daemon.config.claude_command = '/definitely/not/claude';
  const bad = await api('POST', '/api/messages', { body: 'x', target: 'new' });
  assert.equal(bad.status, 424);
  assert.match(bad.json.error, /not on the PATH/);
});
