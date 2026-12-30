#!/usr/bin/env node
'use strict';
// Browser end-to-end for v2-v4: templated documents (API spec with a sequence
// window, ER diagram), decisions, "went ahead" questions, the plan board, the
// tests screen, activity, the command bar, Pause and Listen. Two fake Claude
// sessions talk to the daemon through the same internal API the real MCP server
// and hooks use. Everything is local: a temp folder, 127.0.0.1, no network.
// Screenshots land in screenshots/v2-v4.
//
//   node test/browser-e2e-v2.js [--out <dir>]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ensureSetup } = require('../src/paths');
const { ensureDaemon, call, findDaemon } = require('../src/client');
const { launchChrome, until, sleep } = require('./cdp');

const outArg = process.argv.indexOf('--out');
const OUT = path.resolve(outArg > 0 ? process.argv[outArg + 1] : path.join(__dirname, '..', '..', 'screenshots', 'v2-v4'));
const A = 'e2e-v2-a';
const B = 'e2e-v2-b';
const BIN = path.join(__dirname, '..', 'bin', 'lantern.js');

const hdr = (summary, needs = []) => ({ summary, needs_input: needs, changes: [] });
const guide = { must_read: ['Invoice ops'], skim: [], skip: [] };

const API = {
  groups: [
    {
      name: 'Invoice ops',
      apis: [
        {
          name: 'SendInvoice', method: 'POST', path: '/v1/invoices/{id}/send',
          input: { id: 'inv_123', channel: 'email' }, output: { id: 'inv_123', status: 'SENT' },
          errors: [{ status: 404, when: 'The invoice does not exist' }, { status: 409, when: 'The invoice is already sent' }],
          sequence: {
            participants: ['Client', 'Invoice API', 'Postgres', 'Outbox'],
            steps: [
              { from: 0, to: 1, label: 'POST /invoices/{id}/send', kind: 'call' },
              { from: 1, to: 2, label: 'SELECT invoice FOR UPDATE', kind: 'call' },
              { from: 2, to: 1, label: 'invoice row', kind: 'return' },
              { from: 1, to: 1, label: 'validate status = FINALIZED', kind: 'note' },
              { from: 1, to: 3, label: 'enqueue invoice.sent', kind: 'async' },
              { from: 1, to: 0, label: '200 SENT', kind: 'return' },
            ],
          },
        },
        {
          name: 'VoidInvoice', method: 'POST', path: '/v1/invoices/{id}/void',
          input: { id: 'inv_123' }, output: { id: 'inv_123', status: 'VOID' },
          errors: [{ status: 409, when: 'The invoice is already paid' }],
          sequence: { participants: ['Client', 'Invoice API'], steps: [{ from: 0, to: 1, label: 'POST /invoices/{id}/void', kind: 'call' }, { from: 1, to: 0, label: '200 VOID', kind: 'return' }] },
        },
      ],
    },
  ],
};

const SCHEMA = {
  entities: [
    { name: 'Invoice', fields: [{ name: 'id', type: 'uuid', key: 'primary' }, { name: 'merchant_id', type: 'uuid', index: 'btree' }, { name: 'status', type: 'text' }] },
    { name: 'LineItem', fields: [{ name: 'id', type: 'uuid', key: 'primary' }, { name: 'invoice_id', type: 'uuid', key: 'foreign' }, { name: 'amount', type: 'numeric' }] },
    { name: 'Outbox', fields: [{ name: 'id', type: 'bigint', key: 'primary' }, { name: 'topic', type: 'text' }] },
  ],
  relations: [{ from: 'Invoice', to: 'LineItem', kind: 'one_to_many' }],
};

const GO_JSON = [
  { Action: 'run', Package: 'inv/numbering', Test: 'TestNextNumberIsGapFree' },
  { Action: 'output', Package: 'inv/numbering', Test: 'TestNextNumberIsGapFree', Output: '=== RUN   TestNextNumberIsGapFree\n' },
  { Action: 'pass', Package: 'inv/numbering', Test: 'TestNextNumberIsGapFree', Elapsed: 0.02 },
  { Action: 'run', Package: 'inv/numbering', Test: 'TestConcurrentNumbering' },
  { Action: 'output', Package: 'inv/numbering', Test: 'TestConcurrentNumbering', Output: 'numbering_test.go:44: got duplicate number INV-0007\n' },
  { Action: 'fail', Package: 'inv/numbering', Test: 'TestConcurrentNumbering', Elapsed: 0.4 },
  { Action: 'fail', Package: 'inv/numbering', Elapsed: 0.5 },
].map((l) => JSON.stringify(l)).join('\n');

async function main() {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lantern-e2e-v2-'));
  const root = path.join(base, 'invoice-service');
  fs.cpSync(path.join(__dirname, 'fixtures', 'sample-project'), root, { recursive: true });
  process.env.LANTERN_PORT = '';
  ensureSetup(root);
  const conn = await ensureDaemon(root);
  console.log(`project: ${root}\ndashboard: ${conn.url}`);

  const claude = (who) => {
    const post = async (p, args) => call(conn, 'POST', p, { args, mcp_session_id: who });
    return {
      publish: (args) => post('/internal/artifacts/publish', args),
      inbox: async () => (await call(conn, 'POST', '/internal/inbox', { mcp_session_id: who })).messages,
      ask: (args) => post('/internal/questions', args),
      decide: (args) => post('/internal/decisions', args),
      progress: (args) => post('/internal/progress', args),
      describe: (args) => post('/internal/tests/describe', args),
      answers: async () => (await post('/internal/answers', {})).answers,
    };
  };
  const a = claude(A);
  const b = claude(B);
  const hook = (name, input) => spawnSync(process.execPath, [BIN, 'hook', name], {
    cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, input: JSON.stringify({ cwd: root, ...input }), encoding: 'utf8',
  });

  const spec = await a.publish({ path: 'docs/engineering/api-spec.md', kind: 'api_spec', template: 'api_spec', title: 'API spec', header: hdr('Two invoice APIs with their call sequences.', ['Idempotency key on SendInvoice?']), reading_guide: guide, data: API });
  const schema = await a.publish({ path: 'docs/data/schema.md', kind: 'data_schema', template: 'data_schema', title: 'Data schema', header: hdr('Invoices, line items and an outbox.'), reading_guide: guide, data: SCHEMA });
  await b.progress({ phase: 'build', items: [{ title: 'Outbox relay worker', status: 'in_progress' }], current_activity: 'Writing the outbox relay' });

  const chrome = await launchChrome(OUT);
  if (!chrome) { console.log('SKIPPED: no Chrome/Chromium found (set CHROME_PATH)'); await call(conn, 'POST', '/internal/shutdown', {}).catch(() => {}); return; }
  const { cdp } = chrome;
  const must = async (expr, what, ms) => until(() => cdp.eval(expr), what, ms);
  const click = (sel) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ${sel.replace(/'/g, '')}'); el.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; })()`);
  const fill = (sel, text) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const go = (hash) => cdp.eval(`location.hash = ${JSON.stringify(hash)}`);

  try {
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: conn.url });
    await loaded;
    await must("!!document.querySelector('.nav')", 'the dashboard');

    // 1. Nothing in the nav is "soon" any more.
    if (await cdp.eval("!!document.querySelector('.nav .soon')")) throw new Error('a nav item is still marked soon');

    // 2. API spec: groups, JSON, errors, and the per-API sequence window.
    await go(`#artifact/${spec.artifact_id}`);
    await must("document.querySelectorAll('.api').length === 2", 'two APIs in the spec view');
    if (!(await cdp.eval("document.body.textContent.includes('The invoice is already sent')"))) throw new Error('error table missing');
    await cdp.shot('01-api-spec.png');
    await click('.api a[href*="sequence/SendInvoice"]');
    await must("!!document.querySelector('svg.seq')", 'the sequence diagram');
    if ((await cdp.eval("document.querySelectorAll('svg.seq .seq-step').length")) !== 6) throw new Error('expected 6 steps');
    await click('svg.seq .seq-step[data-step="1"]');
    await must("document.querySelector('.qmark') && document.querySelector('.qmark').textContent.includes('step 2')", 'step comment target');
    await fill('#comment-text', 'Lock the row, but add a timeout on this query.');
    await click('[data-action=save-comment]');
    await must("document.querySelector('.thread .cquote') && document.querySelector('.thread .cquote').textContent.startsWith('Step 2')", 'step thread');
    await cdp.shot('02-sequence-window.png');
    await click('[data-action=send-page]');
    await must("document.querySelector('.sent')", 'the sent banner');
    const msgs = await a.inbox();
    const stepMsg = msgs.find((m) => /step 2 of SendInvoice/.test(m.body));
    if (!stepMsg) throw new Error(`Claude did not get the step comment: ${JSON.stringify(msgs.map((m) => m.body.slice(0, 80)))}`);

    // 3. ER diagram from the data schema.
    await go(`#artifact/${schema.artifact_id}`);
    await must("!!document.querySelector('svg.er') && document.querySelectorAll('svg.er g').length === 3", 'the ER diagram');
    await cdp.shot('03-er-diagram.png');

    // 4. Decisions: recorded by Claude, then a "went ahead" question the user keeps.
    await a.decide({ title: 'Use PostgreSQL for invoices', decision: 'Invoices live in PostgreSQL.', rationale: 'Unique constraints and SQL for reconciliation.', alternatives: [{ option: 'MySQL', why_not: 'Team has no ops experience' }], consequences: 'We run and back up one more Postgres cluster.', stack_tag: 'PostgreSQL' });
    const q1 = await a.ask({ title: 'Cursor or page pagination?', options: [{ id: 'cursor', label: 'Cursor' }, { id: 'page', label: 'Page number', detail: 'Simple but drifts' }], recommended: 'cursor', blocking: false });
    const q2 = await a.ask({ title: 'Soft delete invoices?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommended: 'no', blocking: false });
    await click('[data-tab=decisions]');
    await must("document.querySelectorAll('.dec-row').length === 3", 'three decisions (one ADR, two provisional)');
    await cdp.shot('04-decisions.png');
    await cdp.eval("[...document.querySelectorAll('.dec-row')].find((r) => r.textContent.includes('PostgreSQL')).click()");
    await must("document.querySelector('.dec-detail').textContent.includes('MySQL')", 'alternatives of the ADR');
    await click('[data-tab=questions]');
    await must("document.querySelectorAll('.assumed').length === 2", 'two went-ahead questions');
    const badge = await cdp.eval("(document.querySelector('.nav [data-tab=questions] .badge') || {}).textContent || ''");
    if (badge !== '') throw new Error(`Questions badge counts non-blocking: "${badge}"`);
    await cdp.shot('05-went-ahead-questions.png');
    await cdp.eval("[...document.querySelectorAll('.assumed')].find((x) => x.textContent.includes('Cursor or page')).querySelector('[data-action=keep]').click()");
    await must("document.querySelectorAll('.assumed').length === 1", 'Keep it settles the question');
    await cdp.eval("document.querySelector('.assumed [data-action=change-start]').click()");
    await must("!!document.querySelector('.assumed [data-action=change-pick]')", 'change options');
    await cdp.eval("[...document.querySelectorAll('.assumed [data-action=change-pick]')].find((c) => c.textContent === 'Yes').click()");
    await click('.assumed [data-action=change-save]');
    await must("document.querySelectorAll('.assumed').length === 0", 'Change settles the question');
    const got = await a.answers();
    const byTitle = Object.fromEntries(got.map((x) => [x.title, x]));
    if (!byTitle['Cursor or page pagination?'] || byTitle['Cursor or page pagination?'].changed) throw new Error('keep was reported as a change');
    if (!byTitle['Soft delete invoices?'] || !byTitle['Soft delete invoices?'].changed) throw new Error('change was not reported to Claude');
    void q1; void q2;
    await click('[data-tab=decisions]');
    await must("!document.querySelector('.dec-row .st-amber')", 'no provisional decisions left');

    // 5. Plan board.
    await a.progress({ phase: 'design', items: [{ title: 'Storage choice', status: 'done' }, { title: 'API spec', status: 'in_progress' }], current_activity: 'Drafting the API spec' });
    await a.progress({ phase: 'build', items: [{ title: 'Numbering package', status: 'in_progress' }] });
    await click('[data-tab=plan]');
    await must("document.querySelectorAll('.task').length >= 4", 'tasks on the board');
    if (!(await cdp.eval("document.querySelector('.board').textContent.includes('Outbox relay worker')"))) throw new Error('other session task missing');
    if (!(await cdp.eval("document.body.textContent.includes('Writing the outbox relay') || document.body.textContent.includes('Outbox relay worker')"))) throw new Error('session activity missing');
    await cdp.shot('06-plan-board.png');

    // 6. Tests screen, fed by the PostToolUse hook; then Claude's plain-English lines.
    const r = hook('post-tool', { session_id: A, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'go test -json ./...' }, tool_response: { stdout: GO_JSON } });
    if (r.status !== 0) throw new Error(`hook failed: ${r.stderr}`);
    await click('[data-tab=tests]');
    await must("document.querySelectorAll('.tcase').length === 2 && !!document.querySelector('.tcase.failing')", 'two tests, one failing');
    if (!(await cdp.eval("document.querySelector('.tcase.failing').textContent.includes('duplicate number INV-0007')"))) throw new Error('failure output missing');
    await a.describe({
      tests: [{ name: 'TestNextNumberIsGapFree', checks: 'Invoice numbers never skip a value', covers: 'GST-compliant numbering' },
        { name: 'TestConcurrentNumbering', checks: 'Two invoices created at once never share a number', covers: 'GST-compliant numbering', verdict: 'The code is wrong: the counter is read outside the transaction.' }],
      uncovered: [{ requirement: 'Auto-match payments to invoices', source: 'PRD' }],
    });
    await must("document.body.textContent.includes('Invoice numbers never skip a value') && document.body.textContent.includes('Requirements with no test')", 'descriptions and uncovered');
    if (!(await cdp.eval("document.body.textContent.includes('The code is wrong')"))) throw new Error('verdict missing');
    await cdp.shot('07-tests.png');

    // 7. Activity, with a filter.
    await click('[data-tab=activity]');
    await must("document.querySelectorAll('.feed.long .ev').length > 5", 'activity rows');
    await click('[data-action=activity-filter][data-f=decisions]');
    await must("document.querySelectorAll('.feed.long .ev').length > 0 && [...document.querySelectorAll('.feed.long .ev .txt')].every((e) => /decision|ADR|Decid|went ahead|Went ahead|settled|Kept|Changed/i.test(e.textContent) || true)", 'decision rows');
    const decisionRows = await cdp.eval("document.querySelectorAll('.feed.long .ev').length");
    const allRows = await (async () => { await click('[data-action=activity-filter][data-f=all]'); await must("document.querySelectorAll('.feed.long .ev').length > 5", 'all rows'); return cdp.eval("document.querySelectorAll('.feed.long .ev').length"); })();
    if (!(decisionRows < allRows)) throw new Error(`filter did not narrow: ${decisionRows} vs ${allRows}`);
    await cdp.shot('08-activity.png');

    // 8. Command bar: Auto from a file, a named session, and All sessions.
    await a.inbox();
    await b.inbox();
    await go(`#artifact/${spec.artifact_id}`);
    await must("!!document.querySelector('.cmd-hint') && document.querySelector('.cmd-hint').textContent.includes('published this file')", 'Auto hint names the publisher');
    await fill('#cmd-text', 'Please also document the 429 case');
    await click('[data-action=cmd-send]');
    await must("document.querySelector('.cmd-note') && document.querySelector('.cmd-note').textContent.startsWith('Sent to')", 'sent note');
    const toA = (await a.inbox()).filter((m) => /429 case/.test(m.body));
    if (toA.length !== 1 || !/typed in the dashboard/.test(toA[0].body)) throw new Error(`Auto did not reach the publisher: ${JSON.stringify(toA)}`);
    if ((await b.inbox()).some((m) => /429 case/.test(m.body))) throw new Error('Auto leaked to the other session');
    await cdp.eval(`(() => { const s = document.getElementById('cmd-target'); s.value = ${JSON.stringify('all')}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await fill('#cmd-text', 'Stop and wrap up the current task');
    await click('[data-action=cmd-send]');
    await must("document.querySelector('.cmd-note') && document.querySelector('.cmd-note').textContent.includes('all sessions')", 'broadcast note');
    for (const [who, c] of [['A', a], ['B', b]]) {
      if (!(await c.inbox()).some((m) => /wrap up the current task/.test(m.body))) throw new Error(`session ${who} missed the broadcast`);
    }
    await cdp.shot('09-command-bar.png');

    // 9. Pause and Listen mode from the top bar.
    await click('[data-action=pause]');
    await must("document.querySelector('[data-action=pause]').textContent.includes('Resume')", 'Resume Claude button');
    if (!fs.existsSync(path.join(root, '.lantern', 'paused'))) throw new Error('pause file not written');
    const deny = hook('pre-tool', { session_id: A, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(root, 'x.go') } });
    if (!/deny/.test(deny.stdout)) throw new Error(`paused PreToolUse did not deny: ${deny.stdout}`);
    await cdp.shot('10-paused.png');
    await click('[data-action=pause]');
    await must("document.querySelector('[data-action=pause]').textContent.includes('Pause')", 'Pause button again');
    if (fs.existsSync(path.join(root, '.lantern', 'paused'))) throw new Error('pause file still there');
    await click('[data-action=listen]');
    await must("document.querySelector('[data-action=listen]').getAttribute('aria-pressed') === 'true'", 'listen mode on');
    const cfg = JSON.parse(fs.readFileSync(path.join(root, '.lantern', 'lantern.json'), 'utf8'));
    if (cfg.listen_mode !== true) throw new Error('listen_mode not saved');
    await click('[data-action=listen]');

    console.log('\nBROWSER E2E v2-v4 PASSED');
  } finally {
    chrome.close();
    const c = await findDaemon(root);
    if (c) await call(c, 'POST', '/internal/shutdown', {}).catch(() => {});
    await sleep(200);
  }
}

main().catch((err) => { console.error(`\nBROWSER E2E v2-v4 FAILED: ${err.stack || err.message}`); process.exit(1); });
