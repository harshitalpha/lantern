#!/usr/bin/env node
'use strict';
// Fake Claude: plays a scenario against the real Lantern, the way Claude Code
// would. It spawns the plugin's MCP server and runs hooks through a shell with
// the same JSON Claude Code sends, and it waits where Claude would wait.
//
//   node test/fake-claude.js test/scenarios/blocking-question.json
//       copies the sample project to a temp folder, prints the dashboard link
//       when one exists, and waits for you to answer in the browser
//   --project <dir>   use this folder instead of a temp copy
//   --auto            answer as the scenario's "user" would, over the API
//   --stop            stop the project's daemon at the end
//
// Exit code 0 when every expectation in the scenario held.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { McpClient } = require('./mcp-client');

const PLUGIN = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'sample-project');
const HOOKS = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project') out.project = argv[++i];
    else if (a.startsWith('--')) out[a.slice(2)] = true;
    else out._.push(a);
  }
  return out;
}

const say = (...parts) => console.log(...parts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Runs every command hook registered for an event, through a shell, like Claude Code.
async function runHook(event, root, sessionId, extra = {}) {
  const groups = HOOKS[event] || [];
  if (!groups.length) return { registered: false };
  const payload = {
    session_id: sessionId,
    transcript_path: path.join(os.tmpdir(), `${sessionId}.jsonl`),
    cwd: root,
    hook_event_name: event,
    permission_mode: 'default',
    ...extra,
  };
  const outputs = [];
  for (const g of groups) {
    for (const h of g.hooks) {
      const command = h.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, PLUGIN);
      const r = await new Promise((resolve) => {
        const child = spawn('/bin/sh', ['-c', command], {
          cwd: root,
          env: { ...process.env, CLAUDE_PROJECT_DIR: root, CLAUDE_PLUGIN_ROOT: PLUGIN, CLAUDE_CODE_SESSION_ID: sessionId },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        const timer = setTimeout(() => child.kill(), (h.timeout || 600) * 1000);
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
        child.stdin.end(JSON.stringify(payload));
      });
      let json = null;
      try { json = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* plain text */ }
      outputs.push({ ...r, json });
    }
  }
  return { registered: true, outputs };
}

async function answerAsUser(root, title, user) {
  const { findDaemon, call } = require('../src/client');
  await sleep(user.delay_ms || 500);
  for (let i = 0; i < 100; i++) {
    const conn = await findDaemon(root);
    if (conn) {
      const { questions } = await call(conn, 'GET', '/api/questions?status=open');
      const q = questions.find((x) => x.title === title);
      if (q) {
        const body = user.let_claude_decide ? { let_claude_decide: true, note: user.note } : { answer: user.answer, note: user.note };
        await call(conn, 'POST', `/api/questions/${q.id}/answer`, body);
        say(`  [user]  answered in the dashboard: ${JSON.stringify(body)}`);
        return;
      }
    }
    await sleep(100);
  }
  throw new Error(`question "${title}" never showed up in the dashboard`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = args._[0] || path.join(__dirname, 'scenarios', 'blocking-question.json');
  const scenario = JSON.parse(fs.readFileSync(file, 'utf8'));
  let root = args.project && path.resolve(args.project);
  if (!root) {
    const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lantern-fake-'));
    root = path.join(base, 'invoice-service');
    fs.cpSync(FIXTURE, root, { recursive: true });
  }
  const sessionId = crypto.randomUUID();
  say(`Scenario: ${scenario.name}\n  ${scenario.description}\n  project: ${root}\n  session: ${sessionId}\n`);

  const mcp = new McpClient({ cwd: root, env: { CLAUDE_CODE_SESSION_ID: sessionId } });
  await mcp.initialize();
  const tools = (await mcp.listTools()).map((t) => t.name);
  say(`  [mcp]   tools: ${tools.join(', ')}`);

  const failures = [];
  const check = (step, actual) => {
    for (const [key, want] of Object.entries(step.expect || {})) {
      const got = key === 'lantern_dir' ? fs.existsSync(path.join(root, '.lantern')) : actual && actual[key];
      if (!deepEqual(got, want)) failures.push(`${step.hook || step.call}: expected ${key} = ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    }
  };

  for (const step of scenario.steps) {
    if (step.hook) {
      const r = await runHook(step.hook, root, sessionId, step.hook === 'SessionStart' ? { source: 'startup' } : { stop_hook_active: false });
      if (!r.registered) {
        say(`  [hook]  ${step.hook}: Lantern registers no ${step.hook} hook in this version, so Claude Code lets it through`);
        check(step, { decision: 'allow' });
        continue;
      }
      for (const o of r.outputs) {
        const sys = o.json && o.json.systemMessage;
        const ctx = o.json && o.json.hookSpecificOutput && o.json.hookSpecificOutput.additionalContext;
        say(`  [hook]  ${step.hook} exit ${o.code}${sys ? `\n          shown to user: ${sys}` : ''}${ctx ? `\n          context for Claude: ${ctx.split('\n')[0]}${ctx.includes('\n') ? ' …' : ''}` : ''}`);
        if (sys && /http:\/\/localhost/.test(sys) && !args.auto) say(`\n  Open the dashboard: ${sys.replace(/^Lantern: /, '').split(' · ')[0]}\n`);
      }
      // A hook that prints nothing, or no block, lets the turn end.
      const hookOut = (r.outputs[0] && r.outputs[0].json) || {};
      check(step, { decision: hookOut.decision === 'block' ? 'block' : 'allow', ...hookOut, ...(hookOut.decision === 'block' ? {} : { decision: 'allow' }) });
      continue;
    }

    say(`  [claude] calls ${step.call}${step.args ? ' ' + JSON.stringify(step.args).slice(0, 90) + '…' : ''}`);
    let userDone = null;
    if (step.call === 'ask_user' && args.auto && step.user) userDone = answerAsUser(root, step.args.title, step.user);
    if (step.call === 'ask_user' && !args.auto) {
      // The tool call holds for ~100 s, so print the link as soon as the daemon is up.
      (async () => {
        const { findDaemon } = require('../src/client');
        for (let i = 0; i < 50; i++) {
          const conn = await findDaemon(root);
          if (conn) { say(`\n  >>> Open this in your browser and answer the question: ${conn.url}\n`); return; }
          await sleep(200);
        }
      })();
    }
    let r = await mcp.callTool(step.call, step.args || {});
    if (step.call === 'ask_user' && !r.isError) {
      let printed = false;
      // What Claude does with "waiting": keep calling wait_for_answer.
      while (r.data && r.data.status === 'waiting') {
        if (!printed && !args.auto) {
          say(`\n  Claude is waiting on you. Answer "${step.args.title}" in the dashboard:\n  ${r.data.dashboard_url}\n`);
          printed = true;
        }
        say('  [claude] still waiting, calls wait_for_answer');
        r = await mcp.callTool('wait_for_answer', { question_ids: r.data.question_ids });
      }
    }
    if (userDone) await userDone;
    if (r.isError) say(`  [mcp]   error: ${r.text}`);
    else say(`  [mcp]   ${JSON.stringify(r.data).slice(0, 220)}`);
    check(step, r.data);
  }

  await mcp.close();
  if (args.stop) {
    const { findDaemon, call } = require('../src/client');
    const conn = await findDaemon(root);
    if (conn) await call(conn, 'POST', '/internal/shutdown', {}).catch(() => {});
  }
  if (failures.length) {
    say(`\nFAILED (${failures.length}):\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  say('\nPASSED: every expectation held.');
}

main().catch((err) => { console.error(err.stack || err.message); process.exit(1); });
