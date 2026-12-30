'use strict';
// Layer 6: the full loop with no model. Each scenario runs as its own fake
// Claude process against the real MCP server, hooks and daemon.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

function play(scenario, extraArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'fake-claude.js'), path.join(__dirname, 'scenarios', scenario), '--auto', '--stop', ...extraArgs], {
      env: { ...process.env, LANTERN_PORT: '0', LANTERN_ASK_HOLD_SECONDS: '1' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('scenario: blocking-question', async () => {
  const r = await play('blocking-question.json');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /PASSED/);
  assert.match(r.out, /still waiting, calls wait_for_answer/, 'Claude re-waited across holds');
});
