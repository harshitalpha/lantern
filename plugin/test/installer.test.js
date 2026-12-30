'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'lantern.js');
const FAKE = path.join(__dirname, 'fake-claude-bin.js');
const PLUGIN_DIR = path.join(__dirname, '..');
const INSTALL_SH = path.join(__dirname, '..', '..', 'install.sh');

function world(t, { git = true } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-inst-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(home); fs.mkdirSync(repo);
  if (git) spawnSync('git', ['init', '-q'], { cwd: repo });
  const state = path.join(base, 'state.json');
  const env = { ...process.env, LANTERN_HOME: home, LANTERN_CLAUDE_BIN: FAKE, FAKE_CLAUDE_STATE: state, FAKE_PLUGIN_DIR: PLUGIN_DIR, LANTERN_MARKETPLACE: 'acme/lantern' };
  delete env.FAKE_REFUSE; delete env.FAKE_CLAUDE_VERSION;
  const run = (args, extra = {}, cwd = repo) => spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
  const calls = () => { try { return JSON.parse(fs.readFileSync(state, 'utf8')).calls; } catch { return []; } };
  const installs = () => calls().filter((c) => c[0] === 'plugin' && (c[1] === 'install' || c[1] === 'marketplace'));
  return { base, home, repo, run, calls, installs, link: path.join(home, '.local', 'bin', 'lantern'), env };
}

test('--dry-run prints every step and changes nothing', (t) => {
  const w = world(t);
  const r = w.run(['install', '--scope', 'project', '--dry-run']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /dry run/);
  assert.match(r.stdout, /claude plugin install lantern --marketplace acme\/lantern --scope project --yes/);
  assert.deepEqual(w.installs(), []);
  assert.equal(fs.existsSync(w.link), false);
  assert.equal(fs.existsSync(path.join(w.repo, '.lantern')), false);
});

test('machine install: one command, links `lantern`, no .lantern/, and a second run changes nothing', (t) => {
  const w = world(t);
  const r = w.run(['install']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(w.installs().map((c) => c.slice(0, 2).join(' ')), ['plugin install']);
  assert.deepEqual(w.installs()[0], ['plugin', 'install', 'lantern', '--marketplace', 'acme/lantern', '--scope', 'user', '--yes']);
  assert.equal(fs.readlinkSync(w.link), path.join(PLUGIN_DIR, 'bin', 'lantern.js'));
  assert.equal(fs.existsSync(path.join(w.repo, '.lantern')), false, 'installing creates no .lantern/');
  assert.match(r.stdout, /All good/);
  const again = w.run(['install']);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /Already installed at user scope/);
  assert.equal(w.installs().length, 1, 'no second install call');
});

test('project scope needs a git repo and installs from its root; --force skips the check', (t) => {
  const w = world(t, { git: false });
  const refused = w.run(['install', '--scope', 'project']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /isn't inside one/);
  assert.deepEqual(w.installs(), []);
  assert.equal(fs.existsSync(w.link), false, 'nothing changed');
  const forced = w.run(['install', '--scope', 'project', '--force']);
  assert.equal(forced.status, 0, forced.stderr + forced.stdout);
  assert.match(forced.stdout, /Commit .claude\/settings.json/);
});

test('project scope in a repo runs from the repo root, and `folder`/`machine` are accepted aliases', (t) => {
  const w = world(t);
  const sub = path.join(w.repo, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  const r = w.run(['install', '--scope', 'folder'], {}, sub);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, new RegExp(`Repository root: ${w.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(w.installs()[0].includes('local'));
});

test('an older Claude Code gets marketplace add + install', (t) => {
  const w = world(t);
  const r = w.run(['install'], { FAKE_CLAUDE_VERSION: '2.1.100' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(w.installs().map((c) => c.slice(0, 3).join(' ')), ['plugin marketplace add', 'plugin install lantern@lantern']);
});

test('Claude Code missing: stops before changing anything', (t) => {
  const w = world(t);
  const r = w.run(['install'], { LANTERN_CLAUDE_BIN: path.join(w.base, 'no-such-claude') });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not on your PATH/);
  assert.equal(fs.existsSync(w.link), false);
});

test('a refused marketplace install falls back to --plugin-dir and says so', (t) => {
  const w = world(t);
  const r = w.run(['install'], { FAKE_REFUSE: '1' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /refused/);
  assert.match(r.stdout, /Fallback used: load from disk/);
  assert.match(r.stdout, /claude --plugin-dir .*plugin\.zip/);
  assert.ok(fs.existsSync(path.join(w.home, '.lantern', 'plugin.zip')));
});

test('--fallback standalone writes .mcp.json and hooks, and is idempotent', (t) => {
  const w = world(t);
  const run = () => w.run(['install', '--scope', 'project', '--fallback', 'standalone'], { FAKE_REFUSE: '1' });
  assert.equal(run().status, 0);
  const mcp = JSON.parse(fs.readFileSync(path.join(w.repo, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.lantern.args.slice(1), ['mcp', '--source', 'project']);
  const settings = JSON.parse(fs.readFileSync(path.join(w.repo, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.match(settings.hooks.Stop[0].hooks[0].command, /hook stop --source project/);
  const before = fs.readFileSync(path.join(w.repo, '.claude', 'settings.json'), 'utf8');
  assert.equal(run().status, 0);
  assert.equal(fs.readFileSync(path.join(w.repo, '.claude', 'settings.json'), 'utf8'), before, 'second run changes nothing');
  assert.equal(fs.existsSync(path.join(w.repo, '.lantern')), false);
});

test('--fallback repo copies the plugin into .claude/skills/lantern', (t) => {
  const w = world(t);
  const r = w.run(['install', '--scope', 'project', '--fallback', 'repo'], { FAKE_REFUSE: '1' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(fs.existsSync(path.join(w.repo, '.claude', 'skills', 'lantern', '.claude-plugin', 'plugin.json')));
  assert.equal(fs.existsSync(path.join(w.repo, '.claude', 'skills', 'lantern', 'test')), false, 'tests are not copied');
});

test('uninstall removes the plugin and the command, and leaves .lantern/ and docs/', (t) => {
  const w = world(t);
  w.run(['install']);
  fs.mkdirSync(path.join(w.repo, '.lantern')); fs.writeFileSync(path.join(w.repo, '.lantern', 'x'), '1');
  fs.mkdirSync(path.join(w.repo, 'docs')); fs.writeFileSync(path.join(w.repo, 'docs', 'prd.md'), '# PRD');
  const r = w.run(['uninstall']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(w.calls().some((c) => c[1] === 'uninstall' && c.includes('lantern@lantern')));
  assert.equal(fs.existsSync(w.link), false);
  assert.equal(fs.readFileSync(path.join(w.repo, 'docs', 'prd.md'), 'utf8'), '# PRD');
  assert.ok(fs.existsSync(path.join(w.repo, '.lantern', 'x')));
  assert.match(r.stdout, /rm -rf .lantern/);
});

test('uninstall at one scope keeps the command while another scope uses it', (t) => {
  const w = world(t);
  w.run(['install']);
  w.run(['install', '--scope', 'local']);
  const r = w.run(['uninstall', '--scope', 'local']);
  assert.match(r.stdout, /Kept the `lantern` command/);
  assert.ok(fs.existsSync(w.link));
});

test('doctor passes after install and says how to fix each failure', (t) => {
  const w = world(t);
  const bad = w.run(['doctor']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /FAIL  The Lantern plugin is not installed at any scope\n\s+Fix: run `lantern install`/);
  w.run(['install']);
  const good = w.run(['doctor']);
  assert.equal(good.status, 0, good.stdout);
  for (const line of ['PASS  Claude Code', 'PASS  Plugin installed at: user', 'PASS  The MCP server starts and answers', 'PASS  Hooks registered', 'PASS  The daemon can start', 'No .lantern/']) assert.ok(good.stdout.includes(line), `missing: ${line}\n${good.stdout}`);
  fs.writeFileSync(path.join(w.repo, '.lantern-off'), 'off');
  assert.match(w.run(['doctor']).stdout, /Lantern is off in/);
});

test('install.sh: refuses cleanly with no Claude Code, and --dry-run from a checkout changes nothing', (t) => {
  const w = world(t);
  const sh = (args, env) => spawnSync('sh', [INSTALL_SH, ...args], { cwd: w.repo, env: { ...w.env, ...env }, encoding: 'utf8', timeout: 60000 });
  const noClaude = sh(['--dry-run'], { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin' });
  assert.notEqual(noClaude.status, 0);
  assert.match(noClaude.stderr, /Claude Code \(claude\) is not on your PATH/);
  const bin = path.join(w.base, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(FAKE, path.join(bin, 'claude'));
  const r = sh(['--dry-run', '--scope', 'local'], { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /dry run/);
  assert.deepEqual(w.installs(), []);
  const piped = sh(['--dry-run'], { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, LANTERN_REPO: 'acme/lantern' });
  assert.equal(piped.status, 0);
});
