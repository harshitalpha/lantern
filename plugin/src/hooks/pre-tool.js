'use strict';
// PreToolUse for every tool: (1) documents under docs/ must go through
// publish_artifact; (2) while the user has paused Claude in the dashboard,
// every tool except Lantern's own is refused, which stops work at the next
// tool boundary. Both checks are local file lookups, so this stays fast.

const fs = require('node:fs');
const { findRoot, isOff, isSetUp, hasCommittedProjectSetup, projectPaths } = require('../paths');
const { docsGuard } = require('./docs-guard');

const PAUSED = 'The user paused Claude in their Lantern dashboard. Do not run any more tools. ' +
  'Tell them you are paused and wait; call check_inbox when they resume or send a message.';

function preTool({ installSource = 'plugin', input = {}, env = process.env } = {}) {
  const denied = docsGuard({ installSource, input, env });
  if (denied) return denied;
  const root = findRoot(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  if (isOff(root) || !isSetUp(root)) return null;
  if (installSource === 'plugin' && hasCommittedProjectSetup(root)) return null;
  if (/^mcp__(plugin_)?lantern/.test(String(input.tool_name))) return null;
  if (!fs.existsSync(projectPaths(root).paused)) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PAUSED } };
}

module.exports = { preTool, PAUSED };
