'use strict';
// Process helpers: which `claude` process a hook or MCP server belongs to.
//
// Claude Code spawns stdio MCP servers directly (their parent is the claude
// process) and runs hook commands through a shell. So a hook finds its claude
// process by walking up past shells, and an MCP server just uses its ppid.
// The daemon maps "claude pid -> current session id", which stays right after
// /clear, when the MCP server's CLAUDE_CODE_SESSION_ID goes stale.

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'tcsh', 'csh', 'env', 'cmd.exe', 'powershell', 'pwsh']);

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function processTable() {
  if (process.platform === 'win32') return null;
  const out = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 3000 });
  if (out.status !== 0 || !out.stdout) return null;
  const table = new Map();
  for (const line of out.stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), comm: m[3] });
  }
  return table;
}

// [{pid, comm}] from our parent upwards.
function ancestorChain(startPid = process.ppid, max = 12) {
  const table = processTable();
  const chain = [];
  let pid = startPid;
  while (pid && pid !== 1 && chain.length < max) {
    const p = table && table.get(pid);
    chain.push({ pid, comm: p ? p.comm : '' });
    if (!p) break;
    pid = p.ppid;
  }
  return chain;
}

function isShell(comm) {
  const base = path.basename(String(comm || '')).replace(/^-/, '');
  return SHELLS.has(base);
}

// For a hook: the first ancestor that isn't a shell is Claude Code.
function claudePidForHook() {
  const chain = ancestorChain(process.ppid);
  const hit = chain.find((p) => !isShell(p.comm));
  return hit ? hit.pid : process.ppid;
}

function terminalOf(pid) {
  if (!pid || process.platform === 'win32') return null;
  const out = spawnSync('ps', ['-o', 'tty=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  const tty = (out.stdout || '').trim();
  return tty && tty !== '??' && tty !== '?' ? tty : null;
}

module.exports = { isAlive, ancestorChain, claudePidForHook, terminalOf, isShell };
