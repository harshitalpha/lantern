'use strict';
// v1: publish_artifact rules, versions and diffs, the comment -> send -> inbox
// loop, approve, restore, routing between sessions, and the docs/ guard.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { tmpProject, startDaemon, openWs, runCli } = require('./helpers');
const { normalizePublish, diffBodies } = require('../src/artifacts');
const { render } = require('../src/markdown');
const { ensureSetup } = require('../src/paths');

const CATS = [{ id: 'product' }, { id: 'engineering' }, { id: 'data' }, { id: 'ops' }];
const { Templates } = require('../src/templates');
const RULES = { categories: CATS, templates: new Templates(null), templatesOn: true };
const PRD = { problem: 'Merchants raise invoices by hand.', users: ['Merchants'], goals: ['Send an invoice in a minute'], non_goals: [], success_metrics: ['Time to send'], scope: 'Create and send.', open_questions: [] };
const A = 'claude-session-a';
const B = 'claude-session-b';

const doc = (over = {}) => ({
  path: 'docs/api-spec.md',
  kind: 'free',
  category: 'engineering',
  title: 'API spec',
  header: {
    summary: '14 APIs grouped into Read, Write and Invoice operations.',
    needs_input: ['Cursor or page pagination on ListInvoices?'],
    changes: ['New group: Invoice ops'],
  },
  reading_guide: { must_read: ['Invoice ops'], skim: ['Write APIs'], skip: ['Read APIs'] },
  body: '# API spec\n\nIntro line.\n\n## Read APIs\n\nGetInvoice returns one invoice.\n\n## Invoice ops\n\nSendInvoice sends it.\n',
  ...over,
});

test('publish rules: everything wrong is reported at once', () => {
  const ok = normalizePublish(doc({ category: undefined, kind: 'lld' , template: undefined }), { categories: CATS });
  assert.equal(ok.category, 'engineering');
  assert.equal(ok.body_format, 'markdown');
  assert.equal(normalizePublish(doc({ path: 'docs/prd.md', kind: 'prd', category: undefined, body: undefined, template: 'prd', data: PRD }), RULES).category, 'product');

  const bad = (args) => { try { normalizePublish(args, RULES); } catch (e) { return e.errors.join(' | '); } throw new Error('should have been rejected'); };
  assert.match(bad({}), /path is required.*kind must be.*title is required.*header is required.*reading_guide is required.*body is required/s);
  assert.match(bad(doc({ header: { summary: 'First thing. Second thing happens too.' } })), /one sentence/);
  assert.match(bad(doc({ header: { summary: 'x'.repeat(300) } })), /under 220/);
});

test('publish rules: abbreviations are fine, real problems are not', () => {
  assert.doesNotThrow(() => normalizePublish(doc({ header: { summary: 'Covers e.g. Kafka and i.e. the outbox pattern.' } }), { categories: CATS }));
  const bad = (args) => { try { normalizePublish(args, RULES); } catch (e) { return e.errors.join(' | '); } return ''; };
  assert.match(bad(doc({ reading_guide: {} })), /needs at least one entry/);
  assert.match(bad(doc({ header: { summary: 'ok', changes: ['1', '2', '3', '4', '5', '6'] } })), /at most/);
  assert.match(bad(doc({ path: '../outside.md' })), /relative|under docs/);
  assert.match(bad(doc({ path: '/etc/passwd.md' })), /relative/);
  assert.match(bad(doc({ path: 'src/readme.md' })), /under docs\//);
  assert.match(bad(doc({ path: 'docs/a.txt' })), /\.md or \.html/);
  assert.match(bad(doc({ path: 'docs/../../x.md' })), /relative|under docs/);
  assert.match(bad(doc({ category: undefined })), /category is required/);
  assert.match(bad(doc({ category: 'finance' })), /not defined/);
  assert.match(bad(doc({ template: 'api_spec', data: { groups: [] } })), /does not match kind/);
  assert.match(bad(doc({ path: 'docs/page.html', body_format: 'markdown' })), /does not match/);
  assert.equal(bad(doc({ path: 'docs/page.html', body_format: 'html', body: '<h1>x</h1>' })), '');
});

test('markdown renderer escapes HTML and refuses script links', () => {
  const html = render('# Hi <b>\n\n<script>alert(1)</script> and [x](javascript:alert(1)) and [ok](https://example.com) and `a<b`\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
  assert.ok(!html.includes('<script>'), html);
  assert.ok(!/href="javascript/i.test(html), html);
  assert.match(html, /<h1>Hi &lt;b&gt;<\/h1>/);
  assert.match(html, /<a href="https:\/\/example\.com"/);
  assert.match(html, /<code>a&lt;b<\/code>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<table>.*<th>a<\/th>.*<td>2<\/td>/s);
});

test('section diff: added, removed, changed and unchanged sections', () => {
  const d = diffBodies('# T\n\n## A\n\nold\n\n## B\n\nsame\n\n## Gone\n\nx\n', '# T\n\n## A\n\nnew\n\n## B\n\nsame\n\n## New\n\ny\n');
  const by = Object.fromEntries(d.sections.map((s) => [s.heading, s.status]));
  assert.deepEqual(by, { T: 'same', A: 'changed', B: 'same', New: 'added', Gone: 'removed' });
  const a = d.sections.find((s) => s.heading === 'A');
  assert.ok(a.lines.some((l) => l.t === '-' && l.s === 'old') && a.lines.some((l) => l.t === '+' && l.s === 'new'));
});

test('review loop over the daemon API', async (t) => {
  const root = tmpProject('invoice-service');
  const { daemon, port, token, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  const ws = await openWs(port, token);
  t.after(() => ws.close());

  const publish = (args, who = A) => api('POST', '/internal/artifacts/publish', { args, mcp_session_id: who });
  const inbox = async (who) => (await api('POST', '/internal/inbox', { mcp_session_id: who })).json.messages;
  let id;

  await t.test('publishing writes the file, versions it and snapshots it in the hidden repo', async () => {
    const r = await publish(doc());
    assert.equal(r.status, 200, r.text);
    id = r.json.artifact_id;
    assert.equal(r.json.version, 1);
    assert.equal(r.json.status, 'needs_review');
    assert.equal(r.json.changes_since_previous_version, 'first version');
    assert.match(r.json.viewer_url, new RegExp(`^http://localhost:${port}/\\?t=${token}#artifact/${id}$`));
    assert.equal(fs.readFileSync(path.join(root, 'docs/api-spec.md'), 'utf8'), doc().body);
    assert.ok(fs.existsSync(path.join(root, '.lantern/revisions/.git')) || fs.existsSync(path.join(root, '.lantern/revisions', id)), 'revision store exists');
    const evt = await ws.next('artifact.published');
    assert.equal(evt.data.path, 'docs/api-spec.md');
    assert.equal(evt.data.summary, doc().header.summary);
  });

  await t.test('a rejected publish says why and writes nothing', async () => {
    const r = await publish(doc({ path: 'docs/other.md', header: { summary: 'Two. Sentences here.' } }));
    assert.equal(r.status, 400);
    assert.match(r.json.errors.join(' '), /one sentence/);
    assert.equal(fs.existsSync(path.join(root, 'docs/other.md')), false);
  });

  await t.test('publish refuses a docs/ folder that is a symlink out of the project', async () => {
    const outside = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'outside-'));
    fs.symlinkSync(outside, path.join(root, 'docs/escape'));
    const r = await publish(doc({ path: 'docs/escape/x.md' }));
    assert.equal(r.status, 400);
    assert.match(r.json.errors.join(' '), /outside the project/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  await t.test('listing and reading', async () => {
    const list = (await api('GET', '/api/artifacts')).json.artifacts;
    assert.equal(list.length, 1);
    assert.equal(list[0].summary, doc().header.summary);
    assert.deepEqual(list[0].needs_input, doc().header.needs_input);
    const one = (await api('GET', `/api/artifacts/${id}`)).json;
    assert.equal(one.version.version, 1);
    assert.deepEqual(one.version.reading_guide, doc().reading_guide);
    assert.match(one.rendered, /<h2>Invoice ops<\/h2>/);
    assert.equal(one.version.session_label, 'Session A');
    assert.equal((await api('GET', '/api/artifacts/art_nope')).status, 404);
    assert.equal((await api('GET', `/api/artifacts/${id}?version=9`)).status, 404);
  });

  await t.test('v2 lists what changed since v1', async () => {
    const r = await publish(doc({
      header: { summary: 'Invoice ops now carries idempotency keys.', changes: ['Idempotency key on writes'] },
      body: doc().body.replace('SendInvoice sends it.', 'SendInvoice sends it with an idempotency key.') + '\n## Errors\n\n409 when PAID.\n',
    }));
    assert.equal(r.json.version, 2);
    assert.deepEqual(r.json.changes_since_previous_version.map((x) => x.replace(/\(.*\)/, '').trim()), ['changed section "Invoice ops"', 'added section "Errors"']);
    const versions = (await api('GET', `/api/artifacts/${id}/versions`)).json.versions;
    assert.deepEqual(versions.map((v) => [v.version, v.is_current]), [[2, true], [1, false]]);
    assert.deepEqual(versions[0].changes, ['Idempotency key on writes']);
    const diff = (await api('GET', `/api/artifacts/${id}/diff?from=1&to=2`)).json;
    assert.equal(diff.summary.changed, 1);
    assert.equal(diff.summary.added, 1);
    const old = (await api('GET', `/api/artifacts/${id}?version=1`)).json;
    assert.ok(!old.body.includes('idempotency'), 'old versions are readable from the revision store');
  });

  await t.test('comments are saved as pending first, then sent as one batch to the publishing session', async () => {
    await api('POST', '/internal/sessions/register', { session_id: B, claude_pid: 0, source: 'startup' });
    const c1 = await api('POST', `/api/artifacts/${id}/comments`, { anchor: { type: 'quote', text: 'SendInvoice sends it', before: '## Invoice ops\n\n' }, body: 'Say which status it needs.' });
    const c2 = await api('POST', `/api/artifacts/${id}/comments`, { anchor: { type: 'frame' }, body: 'Add an errors table.' });
    assert.equal(c1.status, 200, c1.text);
    assert.equal(c1.json.comment.status, 'pending');
    assert.equal((await ws.next('comment.created')).data.id, c1.json.comment.id);
    assert.equal((await api('GET', '/api/artifacts')).json.artifacts[0].pending_comments, 2);
    assert.deepEqual(await inbox(A), [], 'pending comments reach nobody');

    assert.equal((await api('POST', `/api/artifacts/${id}/comments`, { anchor: { type: 'quote', text: '' }, body: 'x' })).status, 400);
    assert.equal((await api('POST', `/api/artifacts/${id}/comments`, { anchor: { type: 'frame' }, body: '  ' })).status, 400);
    assert.equal((await api('POST', `/api/artifacts/${id}/comments`, { anchor: { type: 'frame' }, body: 'x', page: 'someone-else' })).status, 400);

    const sent = await api('POST', `/api/pages/${id}/send`, {});
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.json.sent, 2);
    assert.equal(sent.json.artifact.status, 'sent_to_claude');
    assert.equal((await api('POST', `/api/pages/${id}/send`, {})).status, 409, 'nothing left to send');

    assert.deepEqual(await inbox(B), [], 'session B was not the publisher');
    const got = await inbox(A);
    assert.equal(got.length, 1);
    assert.equal(got[0].channel, 'comment');
    assert.match(got[0].body, /^\[lantern inbox\] Comment batch on docs\/api-spec\.md \(v2\): 2 comments/);
    assert.match(got[0].body, /1\. \[comment c_\w+\] On “SendInvoice sends it”: Say which status it needs\./);
    assert.match(got[0].body, /2\. .* On the whole page: Add an errors table\./);
    assert.equal(got[0].comments.length, 2);
    assert.deepEqual(await inbox(A), [], 'delivered exactly once');
    assert.equal((await ws.next('message.delivered')).data.status, 'delivered');
  });

  await t.test('Claude replies in the thread and resolves it', async () => {
    const fb = (await api('POST', '/internal/feedback', { args: { artifact_id: id } })).json;
    assert.equal(fb.comments.length, 2);
    assert.equal(fb.comments[0].status, 'sent');
    const first = fb.comments[0].comment_id;
    const r = await api('POST', '/internal/comments/reply', { args: { comment_id: first, body: 'Needs FINALIZED; added.', resolve: true }, mcp_session_id: A });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.resolved, true);
    const after = (await api('GET', `/api/artifacts/${id}`)).json.comments;
    assert.equal(after.find((c) => c.id === first).status, 'resolved');
    const reply = after.find((c) => c.author === 'claude');
    assert.equal(reply.parent_id, first);
    assert.equal((await api('POST', '/internal/comments/reply', { args: { comment_id: 'c_nope', body: 'x' }, mcp_session_id: A })).status, 404);
  });

  await t.test('approving pins the version and tells the publisher; later edits arrive as a draft', async () => {
    assert.equal((await api('POST', `/api/artifacts/${id}/approve`, { version: 1 })).status, 409, 'only the latest can be approved');
    const r = await api('POST', `/api/artifacts/${id}/approve`, {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.artifact.status, 'approved');
    assert.equal(r.json.artifact.approved_version, 2);
    const msgs = await inbox(A);
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].body, /approved docs\/api-spec\.md v2\. Do not edit that version/);
    const again = await api('POST', `/api/artifacts/${id}/approve`, {});
    assert.equal(again.json.already, true);
    assert.deepEqual(await inbox(A), [], 'approving twice does not message twice');

    const v3 = await publish(doc({ header: { summary: 'Adds pagination.', changes: ['Cursor pagination'] }, body: doc().body + '\n## Pagination\n\nCursor based.\n' }));
    assert.equal(v3.json.version, 3);
    assert.equal(v3.json.status, 'draft');
    const a = (await api('GET', `/api/artifacts/${id}`)).json.artifact;
    assert.equal(a.approved_version, 2);
    assert.equal(a.current_version, 3);
  });

  await t.test('restoring republishes an old version as a new one and sends the undo list at once', async () => {
    assert.equal((await api('POST', `/api/artifacts/${id}/restore`, { version: 3 })).status, 400);
    assert.equal((await api('POST', `/api/artifacts/${id}/restore`, { version: 42 })).status, 404);
    const r = await api('POST', `/api/artifacts/${id}/restore`, { version: 2, reason: 'pagination is out of scope' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.version, 4);
    assert.equal(r.json.restored_from, 2);
    assert.ok(!fs.readFileSync(path.join(root, 'docs/api-spec.md'), 'utf8').includes('Pagination'));
    const versions = (await api('GET', `/api/artifacts/${id}/versions`)).json.versions;
    assert.equal(versions[0].restored_from, 2);
    assert.equal(versions.length, 4, 'nothing is ever deleted');

    const msgs = await inbox(A);
    assert.equal(msgs.length, 1, 'no Send to Claude needed');
    const body = msgs[0].body;
    assert.match(body, /Rollback: the user restored docs\/api-spec\.md to v2; it is now published as v4/);
    assert.match(body, /Their reason: pagination is out of scope/);
    assert.match(body, /Do not reintroduce these changes \(made in v3\):\n- v3: Cursor pagination/);
    assert.match(body, /added section "Pagination"|removed section "Pagination"/);
    assert.match(body, /Task: revert any code you wrote for v3/);
    const plan = daemon.store.progressItems();
    assert.equal(plan.length, 1);
    assert.match(plan[0].title, /Revert code written for docs\/api-spec\.md v3 \(restored to v2\)/);
    assert.equal(plan[0].status, 'todo');
  });

  await t.test('a message for a session that has ended is not stranded', async () => {
    await api('POST', `/api/artifacts/${id}/comments`, { anchor: { type: 'frame' }, body: 'One more thing.' });
    daemon.store.updateSession(daemon.store.sessionByClaudeId(A).id, { status: 'ended' });
    await api('POST', `/api/pages/${id}/send`, {});
    const got = await inbox(B);
    assert.equal(got.length, 1);
    assert.match(got[0].body, /One more thing/);
  });
});

test('html artifacts open in a sandboxed frame', async (t) => {
  const root = tmpProject();
  const { daemon, port, token, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  const page = '<h1>Flow</h1><script>document.title = "ran"</script>';
  const r = await api('POST', '/internal/artifacts/publish', {
    args: doc({ path: 'docs/flow.html', body: page }), mcp_session_id: A,
  });
  assert.equal(r.status, 200, r.text);
  const one = (await api('GET', `/api/artifacts/${r.json.artifact_id}`)).json;
  assert.equal(one.format, 'html');
  assert.equal(one.rendered, null);
  assert.match(one.frame_url, /^\/artifacts\/art_\w+\/frame\?version=1$/);
  const frame = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: one.frame_url, headers: { 'x-lantern-token': token } }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    }).on('error', reject);
  });
  assert.equal(frame.status, 200);
  assert.equal(frame.body, page);
  assert.match(frame.headers['content-security-policy'], /^sandbox allow-scripts; default-src 'none'/);
  assert.ok(!/allow-same-origin/.test(frame.headers['content-security-policy']));
  const md = await api('POST', '/internal/artifacts/publish', { args: doc(), mcp_session_id: A });
  assert.equal((await api('GET', `/artifacts/${md.json.artifact_id}/frame`)).status, 400, 'markdown has no frame');
});

test('the project summary follows the PRD', async (t) => {
  const root = tmpProject();
  const { daemon, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  assert.equal((await api('GET', '/api/project')).json.summary, null);
  await api('POST', '/internal/artifacts/publish', {
    args: doc({ path: 'docs/prd.md', kind: 'prd', category: undefined, title: 'PRD', template: 'prd', data: PRD, body: undefined, header: { summary: 'Invoicing for small merchants.' } }), mcp_session_id: A,
  });
  assert.equal((await api('GET', '/api/project')).json.summary, 'Invoicing for small merchants.');
});

test('docs guard: documents under docs/ must go through publish_artifact', async () => {
  const guard = (root, tool_name, file_path, extra = []) => runCli(['hook', 'docs-guard', '--source', 'plugin', ...extra], {
    cwd: root, env: { CLAUDE_PROJECT_DIR: root }, input: { tool_name, tool_input: { file_path }, cwd: root, hook_event_name: 'PreToolUse' },
  });
  const root = tmpProject();
  const quiet = await guard(root, 'Write', path.join(root, 'docs/a.md'));
  assert.equal(quiet.stdout, '', 'no .lantern/ yet: plain Claude Code behaviour');

  ensureSetup(root);
  const denied = await guard(root, 'Write', path.join(root, 'docs/a.md'));
  const out = JSON.parse(denied.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /publish_artifact/);
  assert.equal(JSON.parse((await guard(root, 'Edit', 'docs/sub/b.html')).stdout).hookSpecificOutput.permissionDecision, 'deny', 'relative paths too');
  assert.equal(JSON.parse((await guard(root, 'MultiEdit', path.join(root, 'docs/c.markdown'))).stdout).hookSpecificOutput.permissionDecision, 'deny');

  for (const [tool, file] of [['Write', path.join(root, 'src/a.md')], ['Write', path.join(root, 'docs/diagram.png')], ['Write', path.join(root, 'docs-old/a.md')],
    ['Write', path.join(root, 'README.md')], ['Read', path.join(root, 'docs/a.md')], ['Write', path.join(os.tmpdir(), 'docs/a.md')]]) {
    assert.equal((await guard(root, tool, file)).stdout, '', `${tool} ${file} is allowed`);
  }
  fs.writeFileSync(path.join(root, '.lantern-off'), 'off\n');
  assert.equal((await guard(root, 'Write', path.join(root, 'docs/a.md'))).stdout, '', 'off means off');
  fs.unlinkSync(path.join(root, '.lantern-off'));
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { lantern: { command: 'lantern' } } }));
  assert.equal((await guard(root, 'Write', path.join(root, 'docs/a.md'))).stdout, '', 'the global copy yields to a committed project setup');
  assert.notEqual((await guard(root, 'Write', path.join(root, 'docs/a.md'), ['--source', 'project'])).stdout, '', 'the project copy still guards');
});
