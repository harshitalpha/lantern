'use strict';
// v3: the plan, test results read from real runs, describe_tests, files touched,
// and the PostToolUse hook that feeds them.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tmpProject, startDaemon, runCli, openWs } = require('./helpers');
const P = require('../src/test-parsers');

const GO_JSON = [
  { Action: 'run', Package: 'inv/numbering', Test: 'TestNext' },
  { Action: 'output', Package: 'inv/numbering', Test: 'TestNext', Output: '--- FAIL: TestNext (0.00s)\n' },
  { Action: 'output', Package: 'inv/numbering', Test: 'TestNext', Output: '    numbering_test.go:14: got 0002, want 0001\n' },
  { Action: 'fail', Package: 'inv/numbering', Test: 'TestNext', Elapsed: 0.01 },
  { Action: 'pass', Package: 'inv/numbering', Test: 'TestPad', Elapsed: 0.002 },
  { Action: 'skip', Package: 'inv/numbering', Test: 'TestSlow', Elapsed: 0 },
  { Action: 'fail', Package: 'inv/numbering', Elapsed: 0.1 },
].map((e) => JSON.stringify(e)).join('\n');

const GO_V = `=== RUN   TestA
--- PASS: TestA (0.00s)
=== RUN   TestB
    b_test.go:9: boom
--- FAIL: TestB (0.02s)
FAIL
FAIL	inv/pay	0.030s
`;

const PYTEST = `============ test session starts ============
tests/test_numbering.py::test_resets_each_year PASSED                [ 33%]
tests/test_numbering.py::test_pads FAILED                            [ 66%]
tests/test_pay.py::test_matches SKIPPED (not yet)                    [100%]
============ FAILURES ============
____________ test_pads ____________

    def test_pads():
>       assert pad(7) == "0007"
E       AssertionError: assert '7' == '0007'

tests/test_numbering.py:9: AssertionError
============ short test summary info ============
FAILED tests/test_numbering.py::test_pads - AssertionError
`;

const JEST = JSON.stringify({ numTotalTestSuites: 1, testResults: [{ name: '/p/src/inv.test.ts', assertionResults: [
  { fullName: 'inv sends', title: 'sends', status: 'passed', duration: 4 },
  { fullName: 'inv voids', title: 'voids', status: 'failed', duration: 2, failureMessages: ['\u001b[31mExpected: 1\u001b[0m'] },
  { fullName: 'inv todo', title: 'todo', status: 'pending' }] }] });

test('parsers: go (json and text), pytest, jest', () => {
  const go = P.parseTestOutput('go test -json ./...', GO_JSON);
  assert.deepEqual(go.map((r) => [r.name, r.status]), [['TestNext', 'fail'], ['TestPad', 'pass'], ['TestSlow', 'skip']]);
  assert.equal(go[0].file, 'inv/numbering');
  assert.match(go[0].error, /got 0002, want 0001/);
  assert.equal(go[1].duration_ms, 2);

  const gv = P.parseTestOutput('go test -v ./inv/...', GO_V);
  assert.deepEqual(gv.map((r) => [r.name, r.status, r.file]), [['TestA', 'pass', 'inv/pay'], ['TestB', 'fail', 'inv/pay']]);
  assert.match(gv[1].error, /boom/);

  const py = P.parseTestOutput('pytest -v', PYTEST);
  assert.deepEqual(py.map((r) => [r.name, r.status]), [['test_resets_each_year', 'pass'], ['test_pads', 'fail'], ['test_matches', 'skip']]);
  assert.equal(py[1].file, 'tests/test_numbering.py');
  assert.match(py[1].error, /assert '7' == '0007'/);

  const js = P.parseTestOutput('npx jest --json', JEST);
  assert.deepEqual(js.map((r) => [r.name, r.status]), [['inv sends', 'pass'], ['inv voids', 'fail'], ['inv todo', 'skip']]);
  assert.equal(js[1].error, 'Expected: 1', 'colour codes stripped');
  const jt = P.parseTestOutput('npm test', 'PASS src/a.test.ts\n  ✓ adds (3 ms)\n  ✕ subtracts (1 ms)\n  ○ skipped thing\n');
  assert.deepEqual(jt.map((r) => r.status), ['pass', 'fail', 'skip']);
});

test('parsers ignore commands that are not test runs, and output they cannot read', () => {
  assert.equal(P.isTestCommand('ls -la'), false);
  assert.equal(P.isTestCommand('cd svc && go test ./...'), true);
  assert.equal(P.isTestCommand('python -m pytest -x'), true);
  assert.deepEqual(P.parseTestOutput('ls', GO_JSON), []);
  assert.deepEqual(P.parseTestOutput('go test ./...', 'ok  \tinv/pay\t0.1s\n'), []);
  assert.deepEqual(P.parseTestOutput('go test ./...', ''), []);
});

test('plan, tests, files touched: over the daemon and the real hook process', async (t) => {
  const root = tmpProject('invoice-service');
  const { daemon, port, token, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  const ws = await openWs(port, token);
  t.after(() => ws.close());
  const A = 'sess-a';
  const progress = (args) => api('POST', '/internal/progress', { args, mcp_session_id: A });
  const hook = (input) => runCli(['hook', 'post-tool', '--source', 'plugin'], { cwd: root, env: { CLAUDE_PROJECT_DIR: root }, input: { session_id: A, cwd: root, hook_event_name: 'PostToolUse', ...input } });

  await t.test('update_progress creates tasks, moves them, and sets what the session is doing', async () => {
    const r = await progress({ phase: 'design', items: [{ title: 'Storage choice', status: 'done' }, { title: 'API spec', status: 'in_progress' }], current_activity: 'Drafting the API spec' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.phase, 'design');
    await progress({ phase: 'build', items: [{ title: 'Numbering package' }] });
    const moved = await progress({ phase: 'design', items: [{ title: 'api spec', status: 'done' }] });
    assert.equal(moved.status, 200);
    const plan = (await api('GET', '/api/progress')).json;
    const design = plan.phases.find((p) => p.id === 'design');
    assert.deepEqual(design.items.map((i) => [i.title, i.status]), [['Storage choice', 'done'], ['API spec', 'done']], 'matched by title, no duplicate');
    assert.equal(design.items[0].session_label, 'Session A');
    assert.equal(plan.current_phase, 'build', 'earliest phase with unfinished tasks');
    assert.equal(plan.sessions[0].current_activity, 'Drafting the API spec');
    assert.equal((await ws.next('progress.updated')).data.phases.length, 5);
    assert.equal((await api('GET', '/api/project')).json.phase, 'build');
    const events = (await api('GET', '/api/events?type=progress')).json.events;
    assert.match(events[0].payload.text, /Session A: API spec → done/);
  });

  await t.test('update_progress rejects what it cannot place', async () => {
    const r = await progress({ phase: 'shipping', items: [{ title: 'x', status: 'finished' }] });
    assert.equal(r.status, 400);
    assert.match(r.json.errors.join(' '), /phase must be one of.*items\[0\]\.status must be one of/);
    assert.equal((await progress({})).status, 400);
  });

  await t.test('the PostToolUse hook records files written, but not docs/ or .lantern/', async () => {
    for (const f of ['internal/invoice/numbering.go', 'docs/api-spec.md', '.lantern/x']) {
      const r = await hook({ tool_name: 'Write', tool_input: { file_path: path.join(root, f) }, tool_response: {} });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, '');
    }
    await hook({ tool_name: 'Edit', tool_input: { file_path: 'internal/invoice/numbering.go' }, tool_response: {} });
    const rows = daemon.work.touchedSince(new Date(0).toISOString());
    assert.deepEqual(rows.map((x) => [x.path, x.n]), [['internal/invoice/numbering.go', 2]]);
  });

  await t.test('test runs are read from the Bash output; describe_tests adds the plain-English line', async () => {
    const r = await hook({ tool_name: 'Bash', tool_input: { command: 'go test -json ./...' }, tool_response: { stdout: GO_JSON, stderr: '' } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await ws.next('tests.updated')).data.totals.fail, 1);
    let view = (await api('GET', '/api/tests')).json;
    assert.deepEqual([view.totals.pass, view.totals.fail, view.totals.skip, view.totals.total], [1, 1, 1, 3]);
    assert.equal(view.undescribed, 3);
    assert.equal(view.failing_without_verdict, 1);
    assert.equal(view.files[0].file, 'inv/numbering');

    const d = await api('POST', '/internal/tests/describe', { mcp_session_id: A, args: {
      tests: [{ name: 'TestNext', file: 'inv/numbering', checks: 'Numbering restarts at 0001 on 1 April.', covers: 'ADR-009', verdict: 'The code is wrong: reset on the financial year, not the calendar year.' },
        { name: 'TestPad', file: 'inv/numbering', checks: 'Numbers are zero-padded to 4 digits.' }],
      uncovered: [{ requirement: 'Reconciliation auto-matches payments', source: 'prd.md › Goals' }] } });
    assert.equal(d.status, 200, d.text);
    view = (await api('GET', '/api/tests')).json;
    const next = view.files[0].tests.find((x) => x.name === 'TestNext');
    assert.equal(next.status, 'fail');
    assert.equal(next.checks, 'Numbering restarts at 0001 on 1 April.');
    assert.match(next.error, /got 0002, want 0001/);
    assert.match(next.verdict, /code is wrong/);
    assert.equal(view.failing_without_verdict, 0);
    assert.equal(view.undescribed, 1);
    assert.deepEqual(view.uncovered, [{ requirement: 'Reconciliation auto-matches payments', source: 'prd.md › Goals' }]);

    // A later run replaces the status; nothing is lost.
    const fixed = GO_JSON.replace('"Action":"fail","Package":"inv/numbering","Test":"TestNext"', '"Action":"pass","Package":"inv/numbering","Test":"TestNext"');
    await hook({ tool_name: 'Bash', tool_input: { command: 'go test -json ./...' }, tool_response: { stdout: fixed } });
    view = (await api('GET', '/api/tests')).json;
    assert.equal(view.totals.fail, 0);
    assert.equal(view.totals.pass, 2);
    assert.equal((await api('POST', '/internal/tests/describe', { mcp_session_id: A, args: { tests: [{ name: 'x' }] } })).status, 400);
  });

  await t.test('a command that is not a test run, or a missing daemon, changes nothing and never fails', async () => {
    const before = (await api('GET', '/api/tests')).json.totals.total;
    await hook({ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: GO_JSON } });
    assert.equal((await api('GET', '/api/tests')).json.totals.total, before);
    const other = tmpProject();
    const r = await runCli(['hook', 'post-tool'], { cwd: other, env: { CLAUDE_PROJECT_DIR: other }, input: { tool_name: 'Bash', tool_input: { command: 'go test ./...' }, tool_response: { stdout: GO_JSON } } });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
  });

  await t.test('a rollback names the files written while the undone versions were current', async () => {
    const pub = (n) => api('POST', '/internal/artifacts/publish', { mcp_session_id: A, args: {
      path: 'docs/notes.md', kind: 'free', category: 'engineering', title: 'Notes', header: { summary: `Version ${n}.` }, reading_guide: { must_read: ['All'] }, body: `# Notes\n\nv${n}\n` } });
    const v1 = await pub(1);
    await pub(2);
    await new Promise((r) => setTimeout(r, 15));
    await hook({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'internal/pay/match.go') }, tool_response: {} });
    const rr = await api('POST', `/api/artifacts/${v1.json.artifact_id}/restore`, { version: 1, reason: 'too much' });
    assert.equal(rr.status, 200, rr.text);
    const msg = (await api('POST', '/internal/inbox', { mcp_session_id: A })).json.messages.find((m) => m.kind === 'rollback');
    assert.match(msg.body, /These files were changed while those versions were current:\n- internal\/pay\/match\.go/);
    assert.ok(!/numbering\.go/.test(msg.body), 'earlier edits are not blamed on v2');
    const plan = (await api('GET', '/api/progress')).json;
    assert.ok(plan.phases.find((p) => p.id === 'build').items.some((i) => /Revert code written for docs\/notes\.md v2 \(restored to v1\): 1 file/.test(i.title)));
  });
});
