'use strict';
// UserPromptSubmit: log what the user typed in the terminal to the activity
// feed, so the dashboard's timeline stays complete. Prints nothing.

const { findRoot, isOff, isSetUp, hasCommittedProjectSetup } = require('../paths');
const { findDaemon, call } = require('../client');
const { claudePidForHook } = require('../proc');

async function prompt({ installSource = 'plugin', input = {}, env = process.env, claudePid } = {}) {
  const root = findRoot(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  if (isOff(root) || !isSetUp(root)) return null;
  if (installSource === 'plugin' && hasCommittedProjectSetup(root)) return null;
  try {
    const conn = await findDaemon(root);
    if (!conn) return null;
    await call(conn, 'POST', '/internal/hook/prompt', {
      session_id: input.session_id || null, claude_pid: claudePid || claudePidForHook(),
      transcript_path: input.transcript_path || null, prompt: input.prompt || '',
    }, { timeoutMs: 3000 });
  } catch { /* never in the way */ }
  return null;
}

module.exports = { prompt };
