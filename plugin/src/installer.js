'use strict';
// The installer behind `lantern install | upgrade | uninstall | doctor | init`.
// A thin wrapper around `claude plugin ...` (see "Lantern — installer spec.md").
// Every step is safe to re-run. Set LANTERN_CLAUDE_BIN to point at another
// `claude` (the tests use a fake one so nothing touches a real Claude Code).

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { VERSION } = require('./version');
const { findRoot, isOff, isSetUp, projectPaths, OFF_MARKER } = require('./paths');

const PLUGIN = 'lantern';
const MARKET = 'lantern';
const PLUGIN_ID = `${PLUGIN}@${MARKET}`;
const MIN_ONE_STEP = '2.1.292'; // `claude plugin install --marketplace` needs this or newer
const SCOPES = ['user', 'project', 'local'];
const SCOPE_ALIAS = { machine: 'user', folder: 'local' };
const REPO_DIR = path.resolve(__dirname, '..', '..');
const PLUGIN_DIR = path.join(REPO_DIR, 'plugin');
const HOME_DIR = () => path.join(process.env.LANTERN_HOME || os.homedir(), '.lantern');
const BIN_DIR = () => path.join(process.env.LANTERN_HOME || os.homedir(), '.local', 'bin');
const claudeBin = () => process.env.LANTERN_CLAUDE_BIN || 'claude';

class Stop extends Error {}
const stop = (msg) => { throw new Stop(msg); };

function cmpVersion(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: opts.cwd, timeout: opts.timeout || 120000, stdio: opts.inherit ? 'inherit' : 'pipe', input: opts.input });
  if (r.error && r.error.code === 'ENOENT') return { missing: true, status: 127, stdout: '', stderr: '' };
  return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function claudeVersion() {
  const r = sh(claudeBin(), ['--version']);
  if (r.missing || r.status !== 0) return null;
  const m = r.stdout.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

function normalizeScope(v) {
  const s = SCOPE_ALIAS[v] || v || 'user';
  if (!SCOPES.includes(s)) stop(`--scope must be one of user, project, local (got "${v}").`);
  return s;
}

function gitRoot(cwd) {
  const r = sh('git', ['rev-parse', '--show-toplevel'], { cwd });
  return r.status === 0 ? r.stdout.trim() : null;
}

// What `claude plugin list --json` says about Lantern: [{scope, enabled, installPath, ...}].
function installed(cwd) {
  const r = sh(claudeBin(), ['plugin', 'list', '--json'], { cwd });
  if (r.status !== 0) return [];
  try { return JSON.parse(r.stdout).filter((p) => p.id === PLUGIN_ID || /^lantern@/.test(p.id)); } catch { return []; }
}

function makeUi(args) {
  const dry = !!args['dry-run'];
  const lines = [];
  const say = (s = '') => { lines.push(s); console.log(s); };
  const step = (n, total, title) => say(`\n[${n}/${total}] ${title}`);
  // Runs a command that changes something; in --dry-run it only prints it.
  const act = (cmd, cmdArgs, opts = {}) => {
    say(`  $ ${cmd === claudeBin() ? 'claude' : cmd} ${cmdArgs.join(' ')}`);
    if (dry) return { status: 0, stdout: '', stderr: '', dry: true };
    return sh(cmd, cmdArgs, { ...opts, inherit: false });
  };
  return { dry, say, step, act, lines };
}

// ---- the lantern command on PATH -------------------------------------------------

function linkCommand(ui) {
  const target = path.join(PLUGIN_DIR, 'bin', 'lantern.js');
  const link = path.join(BIN_DIR(), 'lantern');
  let current = null;
  try { current = fs.readlinkSync(link); } catch { /* none */ }
  if (current === target) ui.say(`  \`lantern\` is already linked at ${link}`);
  else if (ui.dry) ui.say(`  would link ${link} -> ${target}`);
  else {
    fs.mkdirSync(BIN_DIR(), { recursive: true });
    try { fs.unlinkSync(link); } catch { /* not there */ }
    fs.symlinkSync(target, link);
    fs.chmodSync(target, 0o755);
    ui.say(`  linked ${link} -> ${target}`);
  }
  if (!(process.env.PATH || '').split(path.delimiter).includes(BIN_DIR())) {
    ui.say(`  ${BIN_DIR()} is not on your PATH. Add this to your shell profile:\n    export PATH="${BIN_DIR()}:$PATH"`);
  }
}

// ---- fallbacks for locked-down machines ---------------------------------------------

function buildZip(ui) {
  const out = path.join(HOME_DIR(), 'plugin.zip');
  if (ui.dry) { ui.say(`  would build ${out}`); return out; }
  fs.mkdirSync(HOME_DIR(), { recursive: true });
  try { fs.unlinkSync(out); } catch { /* none */ }
  const r = sh('zip', ['-qr', out, '.', '-x', 'test/*', 'node_modules/*'], { cwd: PLUGIN_DIR });
  if (r.status !== 0) return PLUGIN_DIR; // no zip tool: a plain folder works too
  return out;
}

function fallbackPluginDir(ui) {
  const p = buildZip(ui);
  ui.say(`  Fallback used: load from disk for each session. Nothing is installed.
    claude --plugin-dir ${p}
  Where you can't add flags, set CLAUDE_CODE_PLUGIN_DIRS=${p} instead.`);
  return true;
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'test' || e.name === 'node_modules') continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}

function fallbackRepoPlugin(ui, repo) {
  if (!repo) stop('The repository-plugin fallback needs a git repository (or --force).');
  const dest = path.join(repo, '.claude', 'skills', 'lantern');
  if (ui.dry) ui.say(`  would copy the plugin into ${dest}`);
  else copyDir(PLUGIN_DIR, dest);
  ui.say(`  Fallback used: repository plugin at ${dest}. Claude Code loads it for everyone in this repository, with no install step.`);
  return true;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
}

// Lantern without a plugin: the MCP server in .mcp.json, the hooks in .claude/settings.json.
function standalone(ui, root) {
  const bin = path.join(PLUGIN_DIR, 'bin', 'lantern.js');
  const mcpFile = path.join(root, '.mcp.json');
  const settingsFile = path.join(root, '.claude', 'settings.json');
  const mcp = readJson(mcpFile, {});
  mcp.mcpServers = mcp.mcpServers || {};
  mcp.mcpServers.lantern = { command: 'node', args: [bin, 'mcp', '--source', 'project'] };
  const settings = readJson(settingsFile, {});
  settings.hooks = settings.hooks || {};
  const spec = readJson(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'), { hooks: {} }).hooks;
  let added = 0;
  for (const [event, groups] of Object.entries(spec)) {
    const have = (settings.hooks[event] || []).some((g) => (g.hooks || []).some((h) => /lantern\.js"? hook /.test(h.command || '')));
    if (have) continue;
    const mapped = JSON.parse(JSON.stringify(groups).split('${CLAUDE_PLUGIN_ROOT}/bin/lantern.js').join(bin).replace(/--source plugin/g, '--source project'));
    settings.hooks[event] = (settings.hooks[event] || []).concat(mapped);
    added++;
  }
  if (ui.dry) { ui.say(`  would write the lantern server to ${mcpFile} and ${added} hook group(s) to ${settingsFile}`); return true; }
  writeJson(mcpFile, mcp);
  writeJson(settingsFile, settings);
  ui.say(`  Standalone files written: ${mcpFile} and ${settingsFile} (${added} hook group(s) added). Commit them to share with the team.`);
  return true;
}

// ---- install ---------------------------------------------------------------------------

function marketplaceSource(args) {
  return args.marketplace || process.env.LANTERN_MARKETPLACE || REPO_DIR;
}

function extractTarball(ui, file) {
  const dest = path.join(HOME_DIR(), 'lantern');
  if (ui.dry) { ui.say(`  would unpack ${file} into ${dest}`); return; }
  fs.mkdirSync(dest, { recursive: true });
  const r = sh('tar', ['-xzf', file, '-C', dest, '--strip-components=1']);
  if (r.status !== 0) stop(`Could not unpack ${file}: ${r.stderr.trim()}`);
  ui.say(`  unpacked into ${dest}; run ${path.join(dest, 'plugin', 'bin', 'lantern.js')} install --marketplace ${dest}`);
}

async function install(args) {
  const ui = makeUi(args);
  const scope = normalizeScope(args.scope);
  const total = 7;
  const cwd = process.cwd();
  ui.say(`Lantern ${VERSION} installer${ui.dry ? ' (dry run: nothing will be changed)' : ''}, scope: ${scope}`);

  ui.step(1, total, 'Checking prerequisites');
  const cv = claudeVersion();
  if (!cv) stop('Claude Code (`claude`) is not on your PATH. Install it from https://code.claude.com, then run this again. Nothing was changed.');
  const oneStep = cmpVersion(cv, MIN_ONE_STEP) >= 0;
  ui.say(`  Claude Code ${cv}${oneStep ? '' : ` (older than ${MIN_ONE_STEP}: using marketplace add + install)`}; Node ${process.versions.node}; ${process.platform}/${process.arch}`);
  if (!['darwin', 'linux'].includes(process.platform)) stop(`${process.platform} is not supported yet (macOS and Linux). Nothing was changed.`);

  ui.step(2, total, 'Choosing the folder');
  let repo = null;
  if (scope === 'user') ui.say('  Machine scope: no folder needed.');
  else {
    repo = gitRoot(cwd);
    if (!repo && !args.force) stop(`${scope} scope installs into a git repository, and ${cwd} isn't inside one. cd into the repo, or pass --force. Nothing was changed.`);
    repo = repo || cwd;
    ui.say(`  Repository root: ${repo}`);
  }

  if (args.from) { ui.say(`\n  Installing from ${args.from}`); extractTarball(ui, path.resolve(args.from)); return await finish(ui, scope, repo, true); }

  ui.step(3, total, 'Installing the `lantern` command');
  linkCommand(ui);

  ui.step(4, total, 'Installing the plugin');
  const have = installed(repo || cwd).find((p) => p.scope === scope);
  let ok = false;
  let used = 'plugin';
  if (have) { ui.say(`  Already installed at ${scope} scope (${have.id} ${have.version || ''}). Nothing to do.`); ok = true; }
  else {
    const src = marketplaceSource(args);
    if (scope === 'project' && path.isAbsolute(src)) ui.say(`  Note: the marketplace is a local path (${src}); teammates can't use it. Set LANTERN_MARKETPLACE=<owner>/lantern to share.`);
    const opts = { cwd: repo || cwd };
    let r;
    if (oneStep) r = ui.act(claudeBin(), ['plugin', 'install', PLUGIN, '--marketplace', src, '--scope', scope, '--yes'], opts);
    else {
      const add = ui.act(claudeBin(), ['plugin', 'marketplace', 'add', src], opts);
      r = add.status === 0 ? ui.act(claudeBin(), ['plugin', 'install', PLUGIN_ID, '--scope', scope, '--yes'], opts) : add;
    }
    ok = r.status === 0;
    if (!ok) {
      ui.say(`  The plugin install was refused (exit ${r.status}): ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ')}`);
      ui.say('  Trying the fallbacks, in order:');
      const want = args.fallback;
      if (want === 'standalone') { ok = standalone(ui, repo || cwd); used = 'standalone files'; }
      else if (want === 'repo') { ok = fallbackRepoPlugin(ui, repo); used = 'repository plugin'; }
      else if (want === 'none') ok = false;
      else { ok = fallbackPluginDir(ui); used = '--plugin-dir'; }
      if (ok && !want) ui.say('  Other options: `lantern install --fallback repo` (repository plugin) or `--fallback standalone` (writes .mcp.json and .claude/settings.json).');
    }
  }
  if (!ok) stop('Lantern could not be installed. Run `lantern doctor` to see which setting blocked it.');
  if (used !== 'plugin') ui.say(`  Installed via: ${used}`);
  return finish(ui, scope, repo, ok);
}

async function finish(ui, scope, repo, ok) {
  ui.step(5, 7, 'Leaving .lantern/ alone');
  ui.say('  It is created the first time Claude asks a blocking question or publishes a document.');
  ui.step(6, 7, 'Health check');
  if (ui.dry) ui.say('  would run `lantern doctor`');
  else await doctor({ _: [], cwd: repo || process.cwd() }, ui);
  ui.step(7, 7, 'Next steps');
  ui.say(`  1. Start \`claude\` in a project.
  2. Run \`lantern open\` there to see the dashboard.${scope === 'project' ? `
  3. Commit .claude/settings.json and tell teammates to run the same command in their clone.` : ''}
  Tip: turn on auto-update for Lantern's marketplace on the Marketplaces tab in /plugin, or run \`lantern upgrade\`.`);
  return { ok };
}

// ---- upgrade / uninstall -----------------------------------------------------------------

function upgrade(args) {
  const ui = makeUi(args);
  ui.say(`Upgrading Lantern${ui.dry ? ' (dry run)' : ''}`);
  if (fs.existsSync(path.join(REPO_DIR, '.git'))) {
    const r = ui.act('git', ['-C', REPO_DIR, 'pull', '--ff-only']);
    if (r.status !== 0) ui.say(`  git pull failed: ${r.stderr.trim()}`);
  } else ui.say('  This copy is not a git checkout, so the `lantern` command itself is not updated here. Re-run the install script for a new copy.');
  if (!claudeVersion()) stop('Claude Code (`claude`) is not on your PATH.');
  ui.act(claudeBin(), ['plugin', 'marketplace', 'update', MARKET]);
  const r = ui.act(claudeBin(), ['plugin', 'update', PLUGIN_ID]);
  if (r.status !== 0) ui.say(`  plugin update failed: ${(r.stderr || r.stdout).trim()}`);
  ui.say('\nStart a new Claude session or run /reload-plugins to use the new version. Run `lantern stop` in projects with a running dashboard.');
  return { ok: r.status === 0 };
}

function uninstall(args) {
  const ui = makeUi(args);
  const scope = args.scope ? normalizeScope(args.scope) : 'user';
  ui.say(`Uninstalling Lantern from ${scope} scope${ui.dry ? ' (dry run)' : ''}`);
  if (!claudeVersion()) stop('Claude Code (`claude`) is not on your PATH.');
  const cwd = scope === 'user' ? process.cwd() : gitRoot(process.cwd()) || process.cwd();
  const r = ui.act(claudeBin(), ['plugin', 'uninstall', PLUGIN_ID, '--scope', scope], { cwd });
  if (r.status !== 0) ui.say(`  ${(r.stderr || r.stdout).trim() || 'uninstall failed (it may not be installed at that scope)'}`);
  const left = ui.dry ? [] : installed(cwd).filter((p) => !(p.scope === scope));
  if (!left.length) {
    const link = path.join(BIN_DIR(), 'lantern');
    let ours = false;
    try { ours = fs.readlinkSync(link) === path.join(PLUGIN_DIR, 'bin', 'lantern.js'); } catch { /* none */ }
    if (ours && !ui.dry) { fs.unlinkSync(link); ui.say(`  removed ${link}`); }
    else if (ours) ui.say(`  would remove ${link}`);
  } else ui.say(`  Kept the \`lantern\` command: still installed at ${left.map((p) => p.scope).join(', ')} scope.`);
  ui.say(`\nYour project data is untouched: .lantern/ (state, revisions) and docs/ stay as they are.
To remove them by hand: rm -rf .lantern  (and delete the docs you no longer want).`);
  return { ok: r.status === 0 };
}

// ---- doctor ----------------------------------------------------------------------------------

function mcpResponds(bin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, 'mcp', '--source', 'plugin'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const done = (v) => { clearTimeout(timer); try { child.kill(); } catch { /* gone */ } resolve(v); };
    const timer = setTimeout(() => done(false), 8000);
    child.stdout.on('data', (d) => { out += d; if (/"serverInfo"|"protocolVersion"/.test(out)) done(true); });
    child.on('error', () => done(false));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'lantern-doctor', version: '0' } } }) + '\n');
  });
}

function canListen() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(0, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function doctor(args = {}, ui = makeUi(args)) {
  const cwd = args.cwd || process.cwd();
  let failures = 0;
  const pass = (t) => ui.say(`  PASS  ${t}`);
  const fail = (t, fix) => { failures++; ui.say(`  FAIL  ${t}\n        Fix: ${fix}`); };

  ui.say('Lantern doctor');
  const cv = claudeVersion();
  if (!cv) fail('Claude Code is not on your PATH', 'install Claude Code from https://code.claude.com');
  else if (cmpVersion(cv, MIN_ONE_STEP) < 0) fail(`Claude Code ${cv} is older than ${MIN_ONE_STEP} (the one-step install needs it)`, 'run `claude update`');
  else pass(`Claude Code ${cv}`);

  const root = findRoot(cwd);
  const found = cv ? installed(root) : [];
  const standaloneOn = !!(readJson(path.join(root, '.mcp.json'), {}).mcpServers || {}).lantern;
  let installPath = null;
  if (found.length) {
    pass(`Plugin installed at: ${found.map((p) => `${p.scope}${p.enabled === false ? ' (disabled)' : ''}`).join(', ')}`);
    installPath = (found.find((p) => p.enabled !== false) || found[0]).installPath;
    if (found.every((p) => p.enabled === false)) fail('The plugin is installed but disabled', 'run `claude plugin enable lantern@lantern`');
  } else if (standaloneOn) pass('Lantern is set up as standalone files in this project (.mcp.json)');
  else fail('The Lantern plugin is not installed at any scope', 'run `lantern install` (or the one-line install command)');

  const base = installPath && fs.existsSync(installPath) ? installPath : PLUGIN_DIR;
  if (await mcpResponds(path.join(base, 'bin', 'lantern.js'))) pass('The MCP server starts and answers');
  else fail('The MCP server did not answer', `run \`node ${path.join(base, 'bin', 'lantern.js')} mcp\` by hand and read the error`);

  const hooksFile = path.join(base, 'hooks', 'hooks.json');
  const events = Object.keys((readJson(hooksFile, {}).hooks) || {});
  const standaloneHooks = Object.keys(readJson(path.join(root, '.claude', 'settings.json'), {}).hooks || {});
  const need = ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop', 'UserPromptSubmit'];
  const haveEv = events.length ? events : standaloneHooks;
  const missing = need.filter((e) => !haveEv.includes(e));
  if (!missing.length) pass(`Hooks registered (${need.join(', ')})`);
  else fail(`Hooks missing: ${missing.join(', ')}`, 're-run `lantern install`');

  let sqlite = true;
  try { require('node:sqlite'); } catch { sqlite = false; }
  if (!sqlite) fail('This Node has no built-in SQLite', 'use Node 22.13 or newer');
  else if (!(await canListen())) fail('Cannot open a local port on 127.0.0.1', 'check for a firewall or security tool blocking local servers');
  else pass('The daemon can start: SQLite is built in and local ports are free');

  if (isOff(root)) pass(`Lantern is off in ${root} (${OFF_MARKER}); \`lantern on\` switches it back`);
  else if (isSetUp(root)) pass(`.lantern/ in ${root} exists`);
  else pass(`No .lantern/ in ${root} yet. That is normal: it appears the first time Claude asks or publishes`);
  void projectPaths;

  ui.say(failures ? `\n${failures} problem${failures > 1 ? 's' : ''} found.` : '\nAll good.');
  return { ok: failures === 0, failures };
}

// ---- init --standalone ---------------------------------------------------------------------------

function init(args) {
  const ui = makeUi(args);
  if (!args.standalone) stop('Use `lantern init --standalone`: writes the MCP server to .mcp.json and the hooks to .claude/settings.json (no plugin).');
  const root = gitRoot(process.cwd()) || process.cwd();
  standalone(ui, root);
  return { ok: true };
}

module.exports = { installed, claudeVersion, install, upgrade, uninstall, doctor, init, Stop, cmpVersion, PLUGIN_ID };
