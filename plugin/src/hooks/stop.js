'use strict';
// Stop: when Claude is about to end its turn, hand over anything the user sent
// from the dashboard instead (decision "block" + reason), remind it to update
// the plan after code changes, and, in listen mode, wait for a message so a
// session that would sit idle stays reachable. Never starts a daemon; never fails.

const { findRoot, isOff, isSetUp, hasCommittedProjectSetup } = require('../paths');
const { findDaemon, call } = require('../client');
const { claudePidForHook } = require('../proc');

async function stop({ installSource = 'plugin', input = {}, env = process.env, claudePid } = {}) {
  const root = findRoot(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  if (isOff(root) || !isSetUp(root)) return null;
  if (installSource === 'plugin' && hasCommittedProjectSetup(root)) return null;
  try {
    const conn = await findDaemon(root);
    if (!conn) return null;
    const r = await call(conn, 'POST', '/internal/hook/stop', {
      session_id: input.session_id || null,
      claude_pid: claudePid || claudePidForHook(),
      transcript_path: input.transcript_path || null,
      stop_hook_active: !!input.stop_hook_active,
    }, { timeoutMs: 15 * 60 * 1000 });
    return r && r.block ? { decision: 'block', reason: r.reason } : null;
  } catch {
    return null;
  }
}

module.exports = { stop };
