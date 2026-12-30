'use strict';
// Layer 2: the daemon's HTTP API and WebSocket events.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const { tmpProject, startDaemon, openWs, sleep } = require('./helpers');
const { projectPaths } = require('../src/paths');

const ASK = {
  title: 'Which database should invoices live in?',
  options: [{ id: 'pg', label: 'PostgreSQL' }, { id: 'mysql', label: 'MySQL' }],
  recommended: 'pg',
};

function rawGet(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

test('daemon API', async (t) => {
  const root = tmpProject('invoice-service');
  const { daemon, port, token, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));

  await t.test('writes daemon.lock with pid and port', () => {
    const lock = JSON.parse(fs.readFileSync(projectPaths(root).lock, 'utf8'));
    assert.equal(lock.pid, process.pid);
    assert.equal(lock.port, port);
  });

  await t.test('API needs the token; static files and the locked page do not leak data', async () => {
    assert.equal((await api('GET', '/api/project', undefined, { token: '' })).status, 401);
    assert.equal((await api('GET', '/api/project', undefined, { token: 'wrong' })).status, 401);
    assert.equal((await api('GET', '/api/project')).status, 200);
    const page = await rawGet(port, '/');
    assert.equal(page.status, 401);
    assert.ok(!page.body.includes(token));
    assert.equal((await rawGet(port, '/app.js')).status, 200);
  });

  await t.test('rejects a foreign Host header (DNS rebinding)', async () => {
    const r = await rawGet(port, '/api/health', { host: `evil.example:${port}`, 'x-lantern-token': token });
    assert.equal(r.status, 421);
  });

  await t.test('?t= swaps the token for a port-scoped cookie and redirects', async () => {
    const r = await rawGet(port, `/?t=${token}`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/');
    const cookie = r.headers['set-cookie'][0];
    assert.match(cookie, new RegExp(`^lantern_${port}=`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const page = await rawGet(port, '/', { cookie: cookie.split(';')[0] });
    assert.equal(page.status, 200);
    assert.match(page.body, /<div id="app"/);
  });

  await t.test('POST without JSON content-type is refused (CSRF guard)', async () => {
    const r = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/questions/x/answer', headers: { 'x-lantern-token': token, 'content-type': 'text/plain' } }, (res) => resolve(res.statusCode));
      req.on('error', reject);
      req.end('answer=pg');
    });
    assert.equal(r, 415);
  });

  await t.test('project: derived name, PATCH overrides, broadcast', async () => {
    const ws = await openWs(port, token);
    let r = await api('GET', '/api/project');
    assert.equal(r.json.name, 'invoice-service');
    assert.equal(r.json.phases.length, 5);
    r = await api('PATCH', '/api/project', { summary: 'Invoice service for B2B merchants.', phase: 'design', stack: ['Go 1.23', 'REST + Kafka'] });
    assert.equal(r.status, 200);
    assert.equal(r.json.summary, 'Invoice service for B2B merchants.');
    assert.equal(r.json.phase_name, 'Design');
    const ev = await ws.next('project.updated');
    assert.equal(ev.data.phase, 'design');
    assert.equal((await api('PATCH', '/api/project', { phase: 'nope' })).status, 400);
    ws.close();
  });

  await t.test('blocking question: created -> WS event -> answered -> held wait returns', async () => {
    const ws = await openWs(port, token);
    const created = await api('POST', '/internal/questions', { args: ASK, mcp_session_id: 'claude-1', claude_pid: 999001 });
    assert.equal(created.status, 200, created.text);
    const [id] = created.json.question_ids;
    assert.equal(created.json.session.label, 'Session A');

    const ev = await ws.next('question.created');
    assert.equal(ev.data.id, id);
    assert.equal(ev.data.title, ASK.title);
    const st = await ws.next('session.status');
    assert.ok(['active', 'waiting_on_user'].includes(st.data.status));

    // The wait is held open until the answer arrives.
    const t0 = Date.now();
    const waiting = api('POST', '/internal/questions/wait', { question_ids: [id], max_wait_ms: 8000 }, { timeoutMs: 15000 });
    await sleep(300);
    const ans = await api('POST', `/api/questions/${id}/answer`, { answer: 'pg', note: 'team already runs Postgres' });
    assert.equal(ans.status, 200, ans.text);
    const w = await waiting;
    assert.ok(Date.now() - t0 < 4000, 'wait returned as soon as the answer came in');
    assert.equal(w.json.status, 'answered');
    assert.deepEqual(w.json.results[0], {
      question_id: id, title: ASK.title, status: 'answered', answer: 'pg', answer_label: 'PostgreSQL',
      note: 'team already runs Postgres', decided_by: 'user',
    });
    const answered = await ws.next('question.answered');
    assert.equal(answered.data.id, id);

    const again = await api('POST', `/api/questions/${id}/answer`, { answer: 'mysql' });
    assert.equal(again.status, 409, 'a second answer is refused');
    ws.close();
  });

  await t.test('wait returns "waiting" after the hold and keeps the question open', async () => {
    const created = await api('POST', '/internal/questions', { args: ASK, mcp_session_id: 'claude-1', claude_pid: 999001 });
    const [id] = created.json.question_ids;
    const t0 = Date.now();
    const w = await api('POST', '/internal/questions/wait', { question_ids: [id], max_wait_ms: 400 });
    assert.ok(Date.now() - t0 >= 350);
    assert.equal(w.json.status, 'waiting');
    assert.equal(w.json.results[0].status, 'open');
    const open = await api('GET', '/api/questions?status=open');
    assert.ok(open.json.questions.some((q) => q.id === id));
    // "Let Claude decide" answers with the recommended option.
    const r = await api('POST', `/api/questions/${id}/answer`, { let_claude_decide: true });
    assert.equal(r.json.question.answer, 'pg');
    assert.equal(r.json.question.decided_by, 'claude');
  });

  await t.test('timeout with use_recommended closes the question and releases the wait', async () => {
    const created = await api('POST', '/internal/questions', {
      args: { ...ASK, timeout_seconds: 30 }, mcp_session_id: 'claude-1', claude_pid: 999001,
    });
    const [id] = created.json.question_ids;
    // Pull the deadline into the past instead of waiting 30 s.
    daemon.store.db.prepare('UPDATE questions SET deadline_at = ? WHERE id = ?').run(new Date(Date.now() - 1).toISOString(), id);
    const w = await api('POST', '/internal/questions/wait', { question_ids: [id], max_wait_ms: 5000 }, { timeoutMs: 10000 });
    assert.equal(w.json.status, 'answered');
    assert.equal(w.json.results[0].status, 'timed_out');
    assert.equal(w.json.results[0].answer, 'pg');
    assert.equal(w.json.results[0].decided_by, 'claude');
  });

  await t.test('validation errors come back as a 400 with the list', async () => {
    const r = await api('POST', '/internal/questions', { args: { title: 'x', options: ['a', 'b'] }, claude_pid: 999001 });
    assert.equal(r.status, 400);
    assert.ok(r.json.errors.some((e) => /recommended/.test(e)));
    const bad = await api('POST', '/api/questions/q_1/answer', { answer: 'x' });
    assert.equal(bad.status, 404);
  });

  await t.test('sessions: hook registration wins; MCP calls map by claude pid, also after /clear', async () => {
    const pid = 999777; // pretend claude process (not alive, so do not sweep in this test)
    const reg = await api('POST', '/internal/sessions/register', { session_id: 'conv-1', claude_pid: pid, source: 'startup' });
    assert.equal(reg.status, 200);
    const s1 = reg.json.session;
    assert.match(reg.json.url, /\?t=/);
    assert.equal(reg.json.context.project.name, 'invoice-service');

    // MCP server spawned with the same (stale) id maps to the same session.
    let q = await api('POST', '/internal/questions', { args: ASK, mcp_session_id: 'conv-1', claude_pid: pid });
    assert.equal(q.json.session.id, s1.id);

    // /clear: new conversation id from the hook, MCP still has the old id.
    const reg2 = await api('POST', '/internal/sessions/register', { session_id: 'conv-2', claude_pid: pid, source: 'clear' });
    assert.notEqual(reg2.json.session.id, s1.id);
    q = await api('POST', '/internal/questions', { args: ASK, mcp_session_id: 'conv-1', claude_pid: pid });
    assert.equal(q.json.session.id, reg2.json.session.id, 'routed to the new conversation');
    const sessions = (await api('GET', '/api/sessions')).json.sessions;
    assert.equal(sessions.find((s) => s.id === s1.id).status, 'ended');
  });

  await t.test('sessions whose claude process is gone are ended by the sweeper', async () => {
    daemon.sweepSessions();
    const live = (await api('GET', '/api/sessions')).json.sessions.filter((s) => s.status !== 'ended');
    assert.equal(live.length, 0);
  });

  await t.test('bootstrap returns everything the dashboard needs', async () => {
    const b = (await api('GET', '/api/bootstrap')).json;
    assert.ok(b.project && b.sessions && b.questions && b.events);
    assert.ok(b.events.length > 0);
    assert.ok(b.questions.answered.length > 0);
  });
});

test('second daemon in the same folder refuses to start', async (t) => {
  const root = tmpProject();
  const { daemon } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  const { Daemon } = require('../src/daemon');
  const r = await new Daemon(root).start();
  assert.equal(r.started, false);
  assert.equal(r.existing.pid, process.pid);
});
