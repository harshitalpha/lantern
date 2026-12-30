'use strict';
// The Lantern Hub: the machine registry and run files the daemons write, the
// hub core (list, start, stop, forget, locate, New Lantern, notifications) and its
// local server. Everything runs against a temp LANTERN_HOME and temp folders, with
// fake "open terminal / notify" actions, so nothing touches the real ~/.lantern.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runCli, sleep, until } = require('./helpers');
const { request } = require('../src/client');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-hub-')));
const HOME = path.join(base, 'home');
fs.mkdirSync(HOME);
process.env.LANTERN_HOME = HOME; // the daemons the CLI starts inherit this
process.env.LANTERN_HUB_NO_NOTIFY = '1';
process.env.LANTERN_CLAUDE_BIN = path.join(__dirname, 'fake-claude-bin.js'); // never ask the real Claude Code
process.env.FAKE_CLAUDE_STATE = path.join(base, 'claude-state.json');
const hubdir = require('../src/hubdir');
const { Hub, listProjects } = require('../src/hub/hub-core');
const { HubServer } = require('../src/hub/hub-server');

const cli = (args, cwd = base) => runCli(args, { cwd, env: { LANTERN_HOME: HOME } });
function folder(name, { git = true } = {}) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  if (git) spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}
const runFile = (id) => path.join(hubdir.runDir(), `${id}.json`);

test.after(async () => {
  for (const r of listProjects().filter((x) => x.running)) {
    const run = hubdir.readJson(runFile(r.id));
    if (run) { try { process.kill(run.pid, 'SIGTERM'); } catch { /* gone */ } }
  }
  await sleep(300);
  fs.rmSync(base, { recursive: true, force: true });
});

test('a project registers itself and a running daemon writes its run file', async () => {
  const dir = folder('invoice-service');
  assert.equal((await cli(['init', dir, '--name', 'Invoice Service'])).code, 0);
  const entries = hubdir.readRegistry();
  assert.equal(entries.length, 1);
  const id = entries[0].id;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(entries[0].name, 'Invoice Service');
  assert.equal(entries[0].root, dir);
  assert.equal(entries[0].repo_root, fs.realpathSync(dir));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.lantern', 'lantern.json'), 'utf8')).project_id, id, 'the id lives in lantern.json');
  assert.equal(fs.existsSync(runFile(id)), false, 'nothing runs until a daemon starts');

  assert.equal((await cli(['open', dir, '--no-browser'])).code, 0);
  const run = hubdir.readJson(runFile(id));
  assert.ok(run.port > 0 && run.pid > 0 && run.token.length >= 32);
  assert.equal(fs.statSync(runFile(id)).mode & 0o777, 0o600, 'the run file holds the token: owner only');
  assert.ok(Date.now() - Date.parse(run.heartbeat_at) < 15000);

  const h = await request({ port: run.port, token: run.token, method: 'GET', pathname: '/api/health' });
  assert.equal(h.json.project_id, id);
  const s = (await request({ port: run.port, token: run.token, method: 'GET', pathname: '/api/summary' })).json;
  assert.deepEqual(Object.keys(s).sort(), ['blocking_questions', 'failing_tests', 'last_activity_at', 'name', 'pending_reviews', 'phase', 'sessions', 'waiting']);
  assert.equal(s.blocking_questions, 0);

  const list = JSON.parse((await cli(['list', '--json'])).stdout);
  assert.equal(list.length, 1);
  assert.equal(list[0].running, true);
  assert.equal(list[0].port, run.port);
  assert.match((await cli(['list'])).stdout, /Invoice Service\s+running on :\d+/);
});

test('shutdown asks first when a question is open, and --force stops it; the run file goes away', async () => {
  const dir = folder('merchant-portal');
  await cli(['init', dir]);
  await cli(['open', dir, '--no-browser']);
  const id = hubdir.readRegistry().find((e) => e.root === dir).id;
  const run = hubdir.readJson(runFile(id));
  const call = (method, pathname, body) => request({ port: run.port, token: run.token, method, pathname, body });
  const asked = await call('POST', '/internal/questions', { mcp_session_id: 'hub-sess', args: { title: 'Which DB?', options: ['pg', 'mysql'], recommended: 'pg', blocking: true } });
  assert.equal(asked.status, 200, asked.text);
  const s = (await call('GET', '/api/summary')).json;
  assert.equal(s.blocking_questions, 1);
  assert.equal(s.waiting[0].title, 'Which DB?');
  const busy = await call('POST', '/api/daemon/shutdown', {});
  assert.equal(busy.status, 409);
  assert.equal(busy.json.busy, true);
  assert.match(busy.json.reasons.join(' '), /blocking question/);
  assert.ok(fs.existsSync(runFile(id)), 'still running');
  assert.equal((await call('POST', '/api/daemon/shutdown', { force: true })).status, 200);
  await until(() => !fs.existsSync(runFile(id)), 8000);
  const after = listProjects().find((r) => r.id === id);
  assert.equal(after.running, false);
  assert.equal(after.summary.blocking_questions, 1, 'a stopped project keeps its last known counts');
});

test('a crashed daemon leaves a stale run file: shown as stopped, file removed, counts kept', () => {
  const dir = folder('payments-lib');
  const entry = (() => { spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'lantern.js'), 'init', dir], { env: { ...process.env, LANTERN_HOME: HOME } }); return hubdir.readRegistry().find((e) => e.root === dir); })();
  hubdir.writeRun(entry.id, { id: entry.id, pid: process.pid, port: 1, token: 'x', started_at: new Date(Date.now() - 600000).toISOString(), heartbeat_at: new Date(Date.now() - 120000).toISOString(), last_summary: { blocking_questions: 2 } });
  const row = listProjects().find((r) => r.id === entry.id);
  assert.equal(row.running, false, 'heartbeat older than 30 s');
  assert.equal(fs.existsSync(runFile(entry.id)), false, 'stale file deleted');
  assert.equal(row.summary.blocking_questions, 2);
  hubdir.writeRun(entry.id, { id: entry.id, pid: 2147483000, port: 1, token: 'x', started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString() });
  assert.equal(listProjects().find((r) => r.id === entry.id).running, false, 'dead pid');
});

function fakeRunner(log) {
  return {
    open(cmd, args) { log.push([cmd, ...args]); return true; },
    run(cmd, args, opts) {
      if (cmd === 'osascript') { log.push([cmd, ...args]); return { status: 0, stdout: '/Users/x/picked/\n', stderr: '' }; }
      const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: opts && opts.cwd, env: { ...process.env, LANTERN_HOME: HOME } });
      return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
  };
}

test('hub core: start, open, stop, forget, locate, pin, and the apps it opens', async (t) => {
  const log = [];
  const notes = [];
  const hub = new Hub({ runner: fakeRunner(log), notifier: { notify: (title, body) => notes.push([title, body]) } });
  const dir = folder('courier-eta');
  await cli(['init', dir]);
  const id = hubdir.readRegistry().find((e) => e.root === dir).id;

  await t.test('lists a stopped project, then starts it and opens its dashboard URL', async () => {
    let row = (await hub.projects()).find((r) => r.id === id);
    assert.equal(row.running, false);
    const o = await hub.open(id);
    assert.match(o.url, /^http:\/\/localhost:\d+\/\?t=[0-9a-f]+$/);
    row = (await hub.projects()).find((r) => r.id === id);
    assert.equal(row.running, true);
    assert.equal(row.summary.blocking_questions, 0);
  });

  await t.test('notifies once for a new blocking question, a new review and newly failing tests (not on the first look)', async () => {
    notes.length = 0;
    const run = hubdir.readJson(runFile(id));
    const call = (method, pathname, body) => request({ port: run.port, token: run.token, method, pathname, body });
    await hub.projects(); // seeds
    await call('POST', '/internal/questions', { mcp_session_id: 'n1', args: { title: 'Which queue?', options: ['sqs', 'kafka'], recommended: 'sqs', blocking: true } });
    await hub.projects();
    await hub.projects();
    assert.equal(notes.length, 1, JSON.stringify(notes));
    assert.match(notes[0][1], /asks: Which queue\?/);
    assert.equal(notes[0][0], 'courier-eta');
    await call('POST', '/internal/artifacts/publish', { mcp_session_id: 'n1', args: { path: 'docs/a.md', kind: 'free', category: 'engineering', title: 'A', header: { summary: 'A.' }, reading_guide: { must_read: ['a'] }, body: '# A\n' } });
    await hub.projects();
    assert.equal(notes.length, 2);
    assert.match(notes[1][1], /ready for your review/);
    fs.writeFileSync(path.join(hubdir.hubHome(), 'hub.json'), JSON.stringify({ muted: [id] }));
    await call('POST', '/internal/questions', { mcp_session_id: 'n1', args: { title: 'Muted?', options: ['a', 'b'], recommended: 'a', blocking: true } });
    await hub.projects();
    assert.equal(notes.length, 2, 'a muted project stays quiet');
    fs.unlinkSync(path.join(hubdir.hubHome(), 'hub.json'));
  });

  await t.test('Stop asks first when busy; force stops', async () => {
    await assert.rejects(hub.stop(id), (e) => e.status === 409 && e.extra.busy === true);
    assert.deepEqual(await hub.stop(id, true), { ok: true });
    assert.equal((await hub.projects()).find((r) => r.id === id).running, false);
    assert.deepEqual(await hub.stop(id), { ok: true, already: true });
  });

  await t.test('terminal, editor and reveal go through the runner', () => {
    log.length = 0;
    hub.action(id, 'terminal');
    hub.action(id, 'editor');
    hub.action(id, 'reveal');
    assert.equal(log.length, 3);
    if (process.platform === 'darwin') {
      assert.match(log[0].join(' '), /Terminal.*do script.*cd '.*courier-eta' && claude/);
      assert.deepEqual(log[2], ['open', '-R', dir]);
    }
    assert.throws(() => hub.action(id, 'nope'), /unknown action/);
  });

  await t.test('pin, locate a moved folder, mark a missing one, forget', async () => {
    hub.pin(id, true);
    assert.equal(hubdir.readRegistry().find((e) => e.id === id).pinned, true);
    const moved = path.join(base, 'courier-eta-moved');
    fs.renameSync(dir, moved);
    assert.equal((await hub.projects()).find((r) => r.id === id).missing, true);
    await assert.rejects(hub.start(id), /Folder not found/);
    assert.throws(() => hub.locate(id, folder('other-place')), /different Lantern project/);
    assert.equal(hub.locate(id, moved).root, moved);
    assert.equal((await hub.projects()).find((r) => r.id === id).missing, false);
    assert.deepEqual(hub.forget(id), { ok: true });
    assert.equal(hubdir.readRegistry().some((e) => e.id === id), false);
    assert.ok(fs.existsSync(path.join(moved, '.lantern', 'lantern.json')), 'Forget never touches the folder');
    assert.throws(() => hub.forget(id), /not in the hub/);
    // Starting Lantern there again brings it back.
    await cli(['init', moved]);
    assert.ok(hubdir.readRegistry().some((e) => e.id === id));
  });

  await t.test('check-folder reports git, .lantern and the default name', () => {
    const c = hub.checkFolder(folder('coupon-engine'));
    assert.equal(c.git.inside, true);
    assert.equal(c.git.clean, true);
    assert.equal(c.has_lantern, false);
    assert.equal(c.default_name, 'coupon-engine');
    assert.equal(hub.checkFolder(folder('plain', { git: false })).git.inside, false);
    assert.equal(hub.checkFolder(path.join(base, 'nope')).exists, false);
    assert.equal(hub.checkFolder(path.join(base, 'moved-not-there')).is_dir, false);
  });

  await t.test('New Lantern in an existing folder: init, start, and Claude in the terminal with the instruction', async () => {
    const d = folder('coupon-engine');
    log.length = 0;
    const r = await hub.create({ mode: 'existing', folder: d, name: 'coupon-engine', instruction: "A coupon service: it's for merchants", start_claude: 'terminal' });
    assert.equal(r.claude, 'terminal');
    assert.match(r.url, /#questions$/);
    assert.ok(fs.existsSync(path.join(d, '.lantern', 'lantern.json')));
    assert.ok(hubdir.readRegistry().some((e) => e.root === d && e.name === 'coupon-engine'));
    assert.match(log[0].join(' '), /claude 'A coupon service: it'\\\\''s for merchants'/, 'the instruction is shell-quoted');
    assert.equal((await hub.projects()).find((p) => p.root === d).running, true);
    // Already set up: it just registers and opens it.
    const again = await hub.create({ mode: 'existing', folder: d });
    assert.equal(again.claude, 'none');
    assert.equal(hubdir.readRegistry().filter((e) => e.root === d).length, 1);
    await hub.stop(hubdir.readRegistry().find((e) => e.root === d).id, true);
  });

  await t.test('New Lantern in a new folder: creates it, git init, and rejects bad names or an existing folder', async () => {
    const parent = folder('parent', { git: false });
    const r = await hub.create({ mode: 'new', parent, folder_name: 'brand-new', git_init: true, name: 'Brand New' });
    assert.equal(r.root, path.join(parent, 'brand-new'));
    assert.ok(fs.existsSync(path.join(r.root, '.git')));
    assert.equal(r.claude, 'none');
    await assert.rejects(hub.create({ mode: 'new', parent, folder_name: 'brand-new' }), /already exists/);
    await assert.rejects(hub.create({ mode: 'new', parent, folder_name: '../evil' }), /plain name/);
    await assert.rejects(hub.create({ mode: 'existing', folder: path.join(base, 'ghost') }), /not a folder/);
    await hub.stop(hubdir.readRegistry().find((e) => e.root === r.root).id, true);
  });

  await t.test('pick-folder returns the chosen path', () => {
    if (process.platform === 'darwin') assert.deepEqual(hub.pickFolder(), { path: '/Users/x/picked' });
  });
});

test('the hub server: token, host check, JSON-only POSTs, settings, and the list', async (t) => {
  const hub = new Hub({ runner: fakeRunner([]), notifier: { notify() {} } });
  const server = new HubServer({ hub });
  const { port, url } = await server.start(5950);
  t.after(() => server.stop());
  const origin = `http://localhost:${port}`;
  const get = (p, headers = {}) => fetch(origin + p, { headers, redirect: 'manual' });

  assert.equal((await get('/')).status, 401, 'no token, no page');
  assert.equal((await get('/hub-api/projects')).status, 401);
  assert.equal((await get('/?t=wrong')).status, 401);
  const redirect = await get(new URL(url).pathname + new URL(url).search);
  assert.equal(redirect.status, 302);
  const cookie = redirect.headers.get('set-cookie').split(';')[0];
  assert.match(redirect.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await get('/', { cookie })).status, 200);

  const projects = await (await get('/hub-api/projects', { cookie })).json();
  assert.ok(Array.isArray(projects.projects));
  assert.ok('blocking' in projects.totals);
  const post = (p, body, ct = 'application/json') => fetch(origin + '/hub-api' + p, { method: 'POST', headers: { cookie, 'content-type': ct }, body: JSON.stringify(body) });
  assert.equal((await post('/settings', {}, 'text/plain')).status, 415);
  const saved = await (await post('/settings', { terminal: 'iTerm', notifications: { tests: false } })).json();
  assert.equal(saved.terminal, 'iTerm');
  assert.equal(saved.notifications.tests, false);
  assert.equal(saved.notifications.blocking, true);
  assert.equal(hubdir.readJson(hubdir.settingsFile()).terminal, 'iTerm', 'settings live in ~/.lantern/hub.json');
  assert.equal(fs.statSync(hubdir.hubRunFile()).mode & 0o777, 0o600);
  assert.equal((await post('/projects/nope/start', {})).status, 404);
  const chk = await (await post('/check-folder', { path: base })).json();
  assert.equal(chk.is_dir, true);
  assert.equal(chk.plugin_installed, false, 'the fake Claude has no Lantern plugin');
});
