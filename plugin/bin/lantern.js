#!/usr/bin/env node
'use strict';
// The `lantern` command. User-facing: install, open, status, stop, off, on.
// Internal (called by the plugin): daemon, mcp, hook.

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  process.stderr.write(`Lantern needs Node.js 22.13 or newer (found ${process.versions.node}).\n`);
  process.exit(1);
}

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { findRoot, isOff, isSetUp, ensureSetup, projectPaths, exists, OFF_MARKER } = require('../src/paths');
const { VERSION } = require('../src/version');

const HELP = `Lantern ${VERSION}: a localhost dashboard for Claude Code.

Usage:
  lantern install          Install the Claude Code plugin and put \`lantern\` on your PATH
                           [--scope user|project|local] [--version <tag>] [--yes] [--dry-run] [--force]
                           [--from <tarball>] [--fallback plugin-dir|repo|standalone|none]
  lantern upgrade          Update the plugin (and this checkout if it is a git clone)
  lantern uninstall        Remove the plugin  [--scope user|project|local]; never touches .lantern/ or docs/
  lantern doctor           Check Claude Code, the plugin, the MCP server, hooks and the daemon
  lantern init --standalone  Write the MCP server and hooks into this project, with no plugin
  lantern open [<folder>]  Set up Lantern in a folder if needed, start its daemon
                           and open the dashboard   [--no-browser]
  lantern init <folder>    Create .lantern/ and register the project  [--name <name>]
  lantern list [--json]    Every project on this machine and whether it is running
  lantern hub              Open the Lantern Hub: all projects in one window  [--no-browser] [--port N]
  lantern status           Show this folder's Lantern daemon and sessions
  lantern stop [<folder>]  Stop a folder's Lantern daemon (default: this folder)
  lantern off              Switch Lantern off in this folder (writes ${OFF_MARKER})
  lantern on               Switch it back on

Internal, used by the plugin:
  lantern daemon --root <dir>
  lantern mcp [--source plugin|project]
  lantern hook session-start|pre-tool|post-tool|stop|prompt|docs-guard [--source plugin|project]
`;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; } else out[key] = true;
    } else out._.push(a);
  }
  return out;
}

function die(msg) {
  process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n');
  process.exit(1);
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); } catch { /* print only */ }
}

async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => { clearTimeout(timer); resolve(); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(); });
  });
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

// ---- commands ----------------------------------------------------------------

const targetRoot = (args) => (args._[1] ? path.resolve(args._[1]) : findRoot(args.dir || process.cwd()));

async function cmdOpen(args) {
  const { ensureDaemon } = require('../src/client');
  const root = targetRoot(args);
  if (isOff(root)) die(`Lantern is off in ${root}. Run \`lantern on\` first.`);
  const created = !isSetUp(root);
  ensureSetup(root);
  const conn = await ensureDaemon(root);
  if (created) console.log(`Set up Lantern in ${projectPaths(root).dir}`);
  console.log(`${conn.spawned ? 'Started' : 'Already running'}: Lantern for ${root}`);
  console.log(conn.url);
  if (!args['no-browser']) openBrowser(conn.url);
}

async function cmdStatus(args) {
  const { findDaemon, call } = require('../src/client');
  const root = findRoot(args.dir || process.cwd());
  if (isOff(root)) { console.log(`Lantern is off in ${root}.`); return; }
  if (!isSetUp(root)) { console.log(`Lantern is not set up in ${root} yet (it sets itself up on first use, or run \`lantern open\`).`); return; }
  const conn = await findDaemon(root);
  if (!conn) { console.log(`Lantern is set up in ${root}; the daemon is not running.`); return; }
  console.log(`Lantern ${conn.version} for ${root}`);
  console.log(`  pid ${conn.pid}, ${conn.url}`);
  if (conn.version !== VERSION) console.log(`  note: the running daemon is ${conn.version}; this command is ${VERSION}. Run \`lantern stop\` to restart it.`);
  const { sessions } = await call(conn, 'GET', '/api/sessions');
  const live = sessions.filter((s) => s.status !== 'ended');
  console.log(`  ${live.length} live Claude session${live.length === 1 ? '' : 's'}`);
  for (const s of live) console.log(`  - ${s.label}${s.terminal ? ` (${s.terminal})` : ''}: ${s.status}${s.current_activity ? ', ' + s.current_activity : ''}`);
}

async function cmdStop(args) {
  const { findDaemon, call } = require('../src/client');
  const root = targetRoot(args);
  const conn = isSetUp(root) ? await findDaemon(root) : null;
  if (!conn) { console.log('No Lantern daemon is running here.'); return; }
  await call(conn, 'POST', '/internal/shutdown', {});
  const lock = projectPaths(root).lock;
  for (let i = 0; i < 50 && exists(lock); i++) await new Promise((r) => setTimeout(r, 100));
  console.log(`Stopped the Lantern daemon (pid ${conn.pid}).`);
}

// lantern init <folder> --name <name>: create .lantern/ and the registry entry (the hub uses this).
function cmdInit(args) {
  if (args.standalone) return runInstaller('init', args);
  const folder = args._[1];
  if (!folder) die('Usage: lantern init <folder> [--name <name>]   (or: lantern init --standalone)');
  const root = path.resolve(folder);
  if (!exists(root) || !fs.statSync(root).isDirectory()) die(`${root} is not a folder.`);
  if (isOff(root)) die(`Lantern is off in ${root}. Run \`lantern on --dir ${root}\` first.`);
  const already = isSetUp(root);
  const p = ensureSetup(root);
  if (typeof args.name === 'string' && args.name.trim()) {
    const cfg = JSON.parse(fs.readFileSync(p.config, 'utf8'));
    cfg.project_name = args.name.trim();
    fs.writeFileSync(p.config, JSON.stringify(cfg, null, 2) + '\n');
    require('../src/hubdir').register(root, { id: cfg.project_id, name: cfg.project_name, project_name: cfg.project_name });
  }
  console.log(`${already ? 'Lantern was already set up' : 'Set up Lantern'} in ${p.dir}`);
}

// lantern list [--json]: every registered project and whether it is running.
function cmdList(args) {
  const rows = require('../src/hub/hub-core').listProjects();
  if (args.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (!rows.length) { console.log('No Lantern projects registered yet. Run `lantern open` in a project folder.'); return; }
  for (const r of rows) {
    const state = r.missing ? 'folder not found' : r.running ? `running on :${r.port}` : 'stopped';
    console.log(`${r.name.padEnd(24)} ${state.padEnd(20)} ${r.root}`);
  }
}

async function cmdHub(args) {
  const { runHub } = require('../src/hub/hub-server');
  await runHub(args);
}

function cmdOff(args) {
  const root = findRoot(args.dir || process.cwd());
  fs.writeFileSync(path.join(root, OFF_MARKER), 'Lantern is off in this folder. Run `lantern on` to switch it back on.\n');
  console.log(`Lantern is off in ${root}. New Claude sessions here run as plain Claude Code.`);
}

function cmdOn(args) {
  const root = findRoot(args.dir || process.cwd());
  try { fs.unlinkSync(path.join(root, OFF_MARKER)); } catch { /* already on */ }
  console.log(`Lantern is on in ${root}.`);
}

async function runInstaller(name, args) {
  const inst = require('../src/installer');
  try {
    const r = await inst[name](args);
    if (r && r.ok === false) process.exitCode = 1;
  } catch (err) {
    if (err instanceof inst.Stop) die(err.message);
    throw err;
  }
}

async function cmdDaemon(args) {
  const { Daemon } = require('../src/daemon');
  const root = path.resolve(args.root || process.cwd());
  if (!isSetUp(root)) die(`No .lantern/ in ${root}; run \`lantern open\` there first.`);
  const daemon = new Daemon(root, { verbose: !!args.verbose, onStop: () => process.exit(0) });
  const r = await daemon.start();
  if (!r.started) {
    console.log(`Lantern daemon already running for ${root} (pid ${r.existing && r.existing.pid}).`);
    process.exit(0);
  }
  console.log(`Lantern daemon ${VERSION} for ${root}: ${r.url}`);
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => daemon.stop(sig));
  process.on('uncaughtException', (err) => {
    daemon.log('uncaught', err.stack || err.message);
    daemon.stop('crash').finally(() => process.exit(1));
  });
}

function cmdMcp(args) {
  const { McpServer } = require('../src/mcp-server');
  new McpServer({ source: args.source || 'plugin' }).start();
}

async function cmdHook(args) {
  const event = args._[1];
  const input = await readStdinJson();
  if (event === 'session-start') {
    const { sessionStart } = require('../src/hooks/session-start');
    const out = await sessionStart({ installSource: args.source || 'plugin', input });
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }
  if (event === 'post-tool') {
    const { postTool } = require('../src/hooks/post-tool');
    const out = await postTool({ installSource: args.source || 'plugin', input });
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }
  if (event === 'pre-tool') {
    const { preTool } = require('../src/hooks/pre-tool');
    const out = preTool({ installSource: args.source || 'plugin', input });
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }
  if (event === 'stop') {
    const { stop } = require('../src/hooks/stop');
    const out = await stop({ installSource: args.source || 'plugin', input });
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }
  if (event === 'prompt') {
    const { prompt } = require('../src/hooks/prompt');
    await prompt({ installSource: args.source || 'plugin', input });
    return;
  }
  if (event === 'docs-guard') {
    const { docsGuard } = require('../src/hooks/docs-guard');
    const out = docsGuard({ installSource: args.source || 'plugin', input });
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }
  // Unknown events pass through untouched so other plugins' hooks are unaffected.
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (cmd === 'version' || (!cmd && args.version)) { console.log(VERSION); return; }
  switch (cmd) {
    case 'open': return cmdOpen(args);
    case 'status': return cmdStatus(args);
    case 'stop': return cmdStop(args);
    case 'off': return cmdOff(args);
    case 'on': return cmdOn(args);
    case 'install': case 'upgrade': case 'uninstall': case 'doctor': return runInstaller(cmd, args);
    case 'init': return cmdInit(args);
    case 'list': return cmdList(args);
    case 'hub': return cmdHub(args);
    case 'daemon': return cmdDaemon(args);
    case 'mcp': return cmdMcp(args);
    case 'hook': return cmdHook(args);
    case undefined: case 'help': case '-h': console.log(HELP); return;
    default: die(`Unknown command: ${cmd}\n\n${HELP}`);
  }
}

main().catch((err) => die(`lantern: ${err.message}`));
