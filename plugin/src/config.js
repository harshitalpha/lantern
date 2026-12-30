'use strict';
// .lantern/lantern.json: per-project config, committed with the repo.

const fs = require('node:fs');
const path = require('node:path');

const PHASES = [
  { id: 'intent', name: 'Intent' },
  { id: 'design', name: 'Design' },
  { id: 'contracts', name: 'Contracts' },
  { id: 'build', name: 'Build' },
  { id: 'test_ship', name: 'Test & ship' },
];

const DEFAULT_CATEGORIES = [
  { id: 'product', name: 'Product', folder: 'docs/product/' },
  { id: 'engineering', name: 'Engineering', folder: 'docs/engineering/' },
  { id: 'data', name: 'Data', folder: 'docs/data/' },
  { id: 'ops', name: 'Ops', folder: 'docs/ops/' },
];

// Claude Code moves an MCP call that runs past ~120 s into the background, so
// a blocking ask_user holds for at most this long and then asks Claude to
// call wait_for_answer again (see STEP1-VERIFICATION.md, item 3).
const MAX_ASK_HOLD_SECONDS = 110;

function defaultConfig(root) {
  return {
    project_name: path.basename(root),
    project_id: null,
    preferred_port: 5000,
    test_command: null,
    listen_mode: false,
    listen_minutes: 10,
    claude_command: 'claude',
    new_session_args: [],
    templates: true,
    ask_hold_seconds: 100,
    idle_shutdown_minutes: 60,
    categories: DEFAULT_CATEGORIES,
  };
}

function readConfig(root) {
  const file = path.join(root, '.lantern', 'lantern.json');
  let stored = {};
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* defaults */ }
  return { ...defaultConfig(root), ...stored };
}

function askHoldMs(cfg) {
  const env = Number(process.env.LANTERN_ASK_HOLD_SECONDS);
  const raw = Number.isFinite(env) && env > 0 ? env : Number(cfg.ask_hold_seconds) || 100;
  // Tests may shorten the hold below 5 s; never let it exceed the cap.
  const s = Math.min(Math.max(raw, 0.2), MAX_ASK_HOLD_SECONDS);
  return Math.round(s * 1000);
}

module.exports = { PHASES, DEFAULT_CATEGORIES, MAX_ASK_HOLD_SECONDS, defaultConfig, readConfig, askHoldMs };
