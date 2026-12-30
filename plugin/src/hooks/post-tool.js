'use strict';
// PostToolUse: after Claude writes a file or runs tests, tell the daemon, so
// the Plan, Tests and rollback file lists come from what really happened
// rather than from what Claude remembers to report. Quiet and fast: it never
// starts a daemon, never fails a tool call, and never prints unless it has
// something Claude should see.

const { findRoot, isOff, isSetUp, hasCommittedProjectSetup } = require('../paths');
const { findDaemon, call } = require('../client');
const { claudePidForHook } = require('../proc');

async function postTool({ installSource = 'plugin', input = {}, env = process.env, claudePid } = {}) {
  const root = findRoot(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  if (isOff(root) || !isSetUp(root)) return null;
  if (installSource === 'plugin' && hasCommittedProjectSetup(root)) return null;
  try {
    const conn = await findDaemon(root);
    if (!conn) return null;
    const r = await call(conn, 'POST', '/internal/hook/post-tool', {
      session_id: input.session_id || null,
      claude_pid: claudePid || claudePidForHook(),
      transcript_path: input.transcript_path || null,
      cwd: input.cwd || root,
      tool_name: input.tool_name,
      tool_input: input.tool_input || {},
      tool_response: input.tool_response === undefined ? null : input.tool_response,
    }, { timeoutMs: 4000 });
    // Messages the user sent from the dashboard reach Claude as context on its next step.
    if (r && r.additional_context) return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: r.additional_context } };
  } catch { /* a dashboard problem must never get in Claude's way */ }
  return null;
}

module.exports = { postTool };
