'use strict';
// PreToolUse (Write, Edit, MultiEdit): denies writing documents under docs/
// directly, so everything the user should read goes through publish_artifact.
// Only active where Lantern is already set up and on; never blocks elsewhere.

const path = require('node:path');
const fs = require('node:fs');
const { findRoot, isOff, isSetUp, hasCommittedProjectSetup } = require('../paths');

const REASON = 'Publish this through the publish_artifact tool so the user sees it in their Lantern dashboard, ' +
  'with a header and reading guide and a version they can comment on. Send the full content as body; ' +
  'Lantern writes the file under docs/ for you. If this is not a document for the user, write it outside docs/.';

const DOCUMENT = /\.(md|markdown|html?)$/i;

function realish(p) {
  // The file may not exist yet: resolve the deepest ancestor that does.
  let head = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(head) && path.dirname(head) !== head) { tail.unshift(path.basename(head)); head = path.dirname(head); }
  try { head = fs.realpathSync(head); } catch { /* keep as is */ }
  return path.join(head, ...tail);
}

function docsGuard({ installSource = 'plugin', input = {}, env = process.env } = {}) {
  const root = findRoot(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  if (isOff(root) || !isSetUp(root)) return null;
  if (installSource === 'plugin' && hasCommittedProjectSetup(root)) return null;
  const tool = input.tool_name;
  if (!['Write', 'Edit', 'MultiEdit'].includes(tool)) return null;
  const file = input.tool_input && (input.tool_input.file_path || input.tool_input.path);
  if (typeof file !== 'string' || !file) return null;
  const abs = realish(path.isAbsolute(file) ? file : path.join(input.cwd || root, file));
  const docs = realish(path.join(root, 'docs'));
  if (abs !== docs && !abs.startsWith(docs + path.sep)) return null;
  if (!DOCUMENT.test(abs)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: REASON,
    },
  };
}

module.exports = { docsGuard, REASON };
