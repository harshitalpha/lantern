#!/usr/bin/env node
'use strict';
// A stand-in for the `claude` command, for installer tests: it records every call,
// keeps "installed plugins" in $FAKE_CLAUDE_STATE, and refuses installs if FAKE_REFUSE=1.
const fs = require('node:fs');
const args = process.argv.slice(2);
const stateFile = process.env.FAKE_CLAUDE_STATE;
const read = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { plugins: [], calls: [] }; } };
const st = read();
st.calls.push(args);
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st));
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === '--version') { process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION || '2.1.352'} (Claude Code)\n`); process.exit(0); }
if (args[0] === 'plugin') {
  const sub = args[1];
  const scope = flag('--scope') || flag('-s') || 'user';
  if (sub === 'list') { process.stdout.write(JSON.stringify(st.plugins)); process.exit(0); }
  if (sub === 'install') {
    if (process.env.FAKE_REFUSE === '1') { save(); process.stderr.write('Error: plugin installs are blocked by managed settings\n'); process.exit(1); }
    st.plugins.push({ id: 'lantern@lantern', version: '0.1.0', scope, enabled: true, installPath: process.env.FAKE_PLUGIN_DIR });
    save(); process.stdout.write('installed\n'); process.exit(0);
  }
  if (sub === 'uninstall') { st.plugins = st.plugins.filter((p) => p.scope !== scope); save(); process.exit(0); }
}
save();
process.exit(0);
