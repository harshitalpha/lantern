'use strict';
// The lantern command: open (start or reuse), status, stop, off/on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpProject, runCli, stopDaemonIn } = require('./helpers');

test('lantern open starts the daemon once; a second run reuses it on the same port', async (t) => {
  const root = tmpProject();
  t.after(() => stopDaemonIn(root));

  const first = await runCli(['open', '--no-browser'], { cwd: root });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Set up Lantern/);
  assert.match(first.stdout, /Started: Lantern for/);
  const url1 = first.stdout.match(/http:\/\/localhost:\d+\/\?t=\w+/)[0];
  assert.ok(fs.existsSync(path.join(root, '.lantern', '.gitignore')));
  const lock1 = JSON.parse(fs.readFileSync(path.join(root, '.lantern', 'daemon.lock'), 'utf8'));

  const second = await runCli(['open', '--no-browser'], { cwd: root });
  assert.match(second.stdout, /Already running/);
  assert.equal(second.stdout.match(/http:\/\/localhost:\d+\/\?t=\w+/)[0], url1);
  const lock2 = JSON.parse(fs.readFileSync(path.join(root, '.lantern', 'daemon.lock'), 'utf8'));
  assert.equal(lock2.pid, lock1.pid);

  // From a subfolder, lantern finds the project root.
  fs.mkdirSync(path.join(root, 'internal', 'api'), { recursive: true });
  const status = await runCli(['status'], { cwd: path.join(root, 'internal', 'api') });
  assert.match(status.stdout, new RegExp(`pid ${lock1.pid}`));
  assert.match(status.stdout, /0 live Claude sessions/);

  const stop = await runCli(['stop'], { cwd: root });
  assert.match(stop.stdout, /Stopped/);
  assert.equal(fs.existsSync(path.join(root, '.lantern', 'daemon.lock')), false);
});

test('a stale daemon.lock (dead pid) is replaced', async (t) => {
  const root = tmpProject();
  t.after(() => stopDaemonIn(root));
  await runCli(['open', '--no-browser'], { cwd: root });
  await runCli(['stop'], { cwd: root });
  fs.writeFileSync(path.join(root, '.lantern', 'daemon.lock'), JSON.stringify({ pid: 999999, port: 1, started_at: new Date().toISOString() }));
  const r = await runCli(['open', '--no-browser'], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Started/);
});

test('lantern off / on', async () => {
  const root = tmpProject();
  const off = await runCli(['off'], { cwd: root });
  assert.match(off.stdout, /off/);
  assert.ok(fs.existsSync(path.join(root, '.lantern-off')));
  const open = await runCli(['open', '--no-browser'], { cwd: root });
  assert.equal(open.code, 1);
  assert.match(open.stderr, /lantern on/);
  assert.equal(fs.existsSync(path.join(root, '.lantern')), false);
  await runCli(['on'], { cwd: root });
  assert.equal(fs.existsSync(path.join(root, '.lantern-off')), false);
});

test('lantern status in a folder that is not set up', async () => {
  const root = tmpProject();
  const r = await runCli(['status'], { cwd: root });
  assert.match(r.stdout, /not set up/);
  assert.equal(fs.existsSync(path.join(root, '.lantern')), false);
});
