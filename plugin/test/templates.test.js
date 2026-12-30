'use strict';
// v2: templates and their schemas, API spec sequences, decisions (ADRs),
// non-blocking questions with Keep it / Change, and the stack tags.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpProject, startDaemon, openWs } = require('./helpers');
const { Templates } = require('../src/templates');
const { validate } = require('../src/jsonschema');

const A = 'sess-a';
const hdr = (summary) => ({ summary, needs_input: [], changes: [] });
const guide = { must_read: ['All'], skim: [], skip: [] };

const API = {
  groups: [{ name: 'Invoice ops', apis: [{
    name: 'SendInvoice', method: 'POST', path: '/v1/invoices/{id}/send', input: {}, output: { status: 'SENT' },
    errors: [{ status: 409, when: 'invoice is PAID' }],
    sequence: {
      participants: ['Merchant app', 'Invoice API', 'Postgres'],
      steps: [{ from: 0, to: 1, label: 'POST /v1/invoices/{id}/send', kind: 'call' }, { from: 1, to: 2, label: 'status = SENT', kind: 'call' },
        { from: 2, to: 1, label: 'ok', kind: 'return' }, { from: 1, to: 1, label: 'If PAID: 409', kind: 'note' }],
    },
  }] }],
};
const DATA = {
  prd: { problem: 'Merchants raise invoices by hand.', users: ['Merchants'], goals: ['Send in a minute'], non_goals: ['Ledgers'], success_metrics: ['Time to send'], scope: 'Create and send.', open_questions: [] },
  design_doc: { context: 'Context.', architecture: 'One service.', components: [{ name: 'API', responsibility: 'HTTP' }], data_flow: 'Request to DB.', failure_modes: [{ failure: 'DB down', handling: '503' }], alternatives: [{ option: 'Lambda', why_not: 'Cold starts' }] },
  lld: { packages: [{ name: 'invoice', responsibility: 'Numbering', interfaces: ['NextNumber(ctx) (string, error)'] }], algorithms: [{ name: 'Numbering', description: 'Gapless per merchant.' }], transaction_boundaries: ['Create + number in one tx'], error_handling: 'Wrap with %w.' },
  api_spec: API,
  adr: { context: 'Need a DB.', decision: 'Postgres.', alternatives: [{ option: 'MySQL', why_not: 'No ops experience' }], consequences: 'We run Postgres.', status: 'accepted' },
  data_schema: { entities: [{ name: 'invoices', fields: [{ name: 'id', type: 'uuid', key: 'pk' }, { name: 'merchant_id', type: 'uuid', index: 'btree' }] }, { name: 'line_items', fields: [{ name: 'invoice_id', type: 'uuid', key: 'fk' }] }], relations: [{ from: 'invoices', to: 'line_items', kind: 'one_to_many' }] },
};

test('schema validator names the path of every problem', () => {
  const errs = validate({ groups: [{ name: '', apis: [{ name: 'X', method: 'FETCH' }] }] }, new Templates(null).schema('api_spec'));
  assert.ok(errs.some((e) => /data\.groups\[0\]\.name: must not be empty/.test(e)), errs.join('\n'));
  assert.ok(errs.some((e) => /apis\[0\]\.method: must be one of GET, POST/.test(e)));
  assert.ok(errs.some((e) => /apis\[0\]\.sequence: is required/.test(e)));
  assert.deepEqual(validate({}, { type: 'object', required: ['a'], properties: { a: { type: 'integer' } } }), ['data.a: is required']);
});

test('every built-in template renders valid data, and rejects data that does not fit', () => {
  const t = new Templates(null);
  assert.deepEqual(t.kinds().sort(), ['adr', 'api_spec', 'data_schema', 'design_doc', 'lld', 'prd']);
  for (const kind of t.kinds()) {
    const r = t.render(kind, `Title ${kind}`, DATA[kind]);
    assert.deepEqual(r.errors, [], kind);
    assert.match(r.body, new RegExp(`^# Title ${kind}`));
    const d = t.describe(kind);
    assert.ok(d.schema && d.description && d.guidance, `${kind} describes itself`);
    assert.ok(t.render(kind, 'x', {}).errors.length > 0, `${kind} rejects {}`);
  }
  const body = t.render('api_spec', 'API spec', API).body;
  assert.match(body, /### SendInvoice/);
  assert.match(body, /1\. Merchant app → Invoice API \(call\): POST \/v1\/invoices\/\{id\}\/send/);
  assert.match(body, /4\. Invoice API → Invoice API \(note\): If PAID: 409/);
});

test('API specs: sequence indexes and API names are checked', () => {
  const t = new Templates(null);
  const bad = JSON.parse(JSON.stringify(API));
  bad.groups[0].apis[0].sequence.steps[0].to = 7;
  assert.match(t.render('api_spec', 'x', bad).errors.join(' '), /indexes into participants \(0 to 2\)/);
  const dup = JSON.parse(JSON.stringify(API));
  dup.groups[0].apis.push(dup.groups[0].apis[0]);
  assert.match(t.render('api_spec', 'x', dup).errors.join(' '), /used twice/);
  const slash = JSON.parse(JSON.stringify(API));
  slash.groups[0].apis[0].name = 'Send/Invoice';
  assert.match(t.render('api_spec', 'x', slash).errors.join(' '), /must not contain/);
  const rel = JSON.parse(JSON.stringify(DATA.data_schema));
  rel.relations[0].to = 'ghosts';
  assert.match(t.render('data_schema', 'x', rel).errors.join(' '), /"ghosts" is not one of the entities/);
});

test('a project can override a template schema', () => {
  const root = tmpProject();
  const dir = path.join(root, '.lantern/templates/prd');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({ type: 'object', required: ['problem'], properties: { problem: { type: 'string', minLength: 1 } } }));
  const t = new Templates(path.join(root, '.lantern/templates'));
  assert.deepEqual(t.render('prd', 'PRD', { problem: 'Just this.' }).errors, [], 'the project schema applies');
});

test('templated publishing, decisions and non-blocking questions over the daemon API', async (t) => {
  const root = tmpProject('invoice-service');
  const { daemon, port, token, api } = await startDaemon(root);
  t.after(() => daemon.stop('test'));
  const ws = await openWs(port, token);
  t.after(() => ws.close());
  const publish = (args) => api('POST', '/internal/artifacts/publish', { args, mcp_session_id: A });
  const decide = (args) => api('POST', '/internal/decisions', { args, mcp_session_id: A });
  const ask = (args) => api('POST', '/internal/questions', { args, mcp_session_id: A });

  await t.test('list_templates describes all six', async () => {
    const r = await api('POST', '/internal/templates', {});
    assert.equal(r.json.templates.length, 6);
    const spec = r.json.templates.find((x) => x.kind === 'api_spec');
    assert.equal(spec.default_category, 'engineering');
    assert.ok(spec.example.groups);
  });

  await t.test('a kind with a template must use it; bad data is rejected with the schema errors', async () => {
    const free = await publish({ path: 'docs/api.md', kind: 'api_spec', title: 'API', header: hdr('Spec.'), reading_guide: guide, body: '# nope' });
    assert.equal(free.status, 400);
    assert.match(free.json.errors.join(' '), /kind "api_spec" has a template/);
    const bad = await publish({ path: 'docs/api.md', kind: 'api_spec', template: 'api_spec', title: 'API', header: hdr('Spec.'), reading_guide: guide, data: { groups: [{ name: 'G', apis: [{ name: 'A' }] }] } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.errors.join('\n'), /data\.groups\[0\]\.apis\[0\]\.method: is required/);
    assert.equal(fs.existsSync(path.join(root, 'docs/api.md')), false);
  });

  let apiId;
  await t.test('valid data is rendered to markdown, stored as data, and the template is recorded', async () => {
    const r = await publish({ path: 'docs/api-spec.md', kind: 'api_spec', template: 'api_spec', title: 'API spec', header: hdr('One API for sending invoices.'), reading_guide: guide, data: API });
    assert.equal(r.status, 200, r.text);
    apiId = r.json.artifact_id;
    assert.match(fs.readFileSync(path.join(root, 'docs/api-spec.md'), 'utf8'), /### SendInvoice/);
    const one = (await api('GET', `/api/artifacts/${apiId}`)).json;
    assert.equal(one.artifact.template, 'api_spec');
    assert.deepEqual(one.data, API);
    assert.equal(one.artifact.category, 'engineering');
  });

  await t.test('changing a step shows up in the spec diff', async () => {
    const next = JSON.parse(JSON.stringify(API));
    next.groups[0].apis[0].sequence.steps[1].label = 'status = FINALIZED then SENT';
    const r = await publish({ path: 'docs/api-spec.md', kind: 'api_spec', template: 'api_spec', title: 'API spec', header: hdr('Send now finalizes first.'), reading_guide: guide, data: next });
    assert.equal(r.json.version, 2);
    const d = (await api('GET', `/api/artifacts/${apiId}/diff?from=1&to=2`)).json;
    assert.ok(d.sections.some((s) => s.lines.some((l) => l.t === '+' && /FINALIZED then SENT/.test(l.s))), 'changed step is in the diff');
  });

  await t.test('step comments go on their own sequence page and are sent separately', async () => {
    const page = `${apiId}/sequence/SendInvoice`;
    const c = await api('POST', `/api/artifacts/${apiId}/comments`, { page, anchor: { type: 'step', api: 'SendInvoice', step: 1, label: 'status = FINALIZED then SENT' }, body: 'Do it in one statement.' });
    assert.equal(c.status, 200, c.text);
    await api('POST', `/api/artifacts/${apiId}/comments`, { anchor: { type: 'frame' }, body: 'File-level note.' });
    const sent = await api('POST', `/api/pages/${encodeURIComponent(page)}/send`, {});
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.json.sent, 1, 'only the sequence window\'s comment');
    const inbox = (await api('POST', '/internal/inbox', { mcp_session_id: A })).json.messages;
    assert.match(inbox[0].body, /On step 2 of SendInvoice/);
    assert.equal((await api('GET', '/api/artifacts')).json.artifacts[0].pending_comments, 1, 'the file comment is still pending');
  });

  await t.test('record_decision writes an ADR artifact, appears in /api/decisions and the stack', async () => {
    const r = await decide({ title: 'Use PostgreSQL for invoices', decision: 'Invoices live in PostgreSQL.', rationale: 'Unique constraints and SQL for reconciliation.',
      alternatives: [{ option: 'MySQL', why_not: 'Team has no ops experience' }], stack_tag: 'PostgreSQL' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.adr, 'ADR-001');
    assert.equal(r.json.status, 'accepted');
    assert.equal(r.json.path, 'docs/adr/001-use-postgresql-for-invoices.md');
    assert.match(fs.readFileSync(path.join(root, r.json.path), 'utf8'), /\*\*Status:\*\* accepted/);
    const list = (await api('GET', '/api/decisions')).json.decisions;
    assert.equal(list[0].adr, 'ADR-001');
    assert.equal(list[0].artifact_path, r.json.path);
    assert.deepEqual((await api('GET', '/api/project')).json.stack, ['PostgreSQL']);
    const art = (await api('GET', `/api/artifacts/${r.json.artifact_id}`)).json.artifact;
    assert.equal(art.status, 'approved', 'a settled decision is not waiting for review');
    assert.equal((await ws.next('decision.recorded')).data.adr, 'ADR-001');
  });

  await t.test('record_decision rejects what is missing, and supersede retires the old ADR and its stack tag', async () => {
    const bad = await decide({ title: 'x' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.errors.join(' '), /decision is required.*rationale is required/);
    assert.equal((await decide({ title: 'x', decision: 'y', rationale: 'z', supersedes: 99 })).status, 400);
    const r = await decide({ title: 'Move invoices to CockroachDB', decision: 'Use CockroachDB.', rationale: 'Multi-region.', supersedes: 1, stack_tag: 'CockroachDB' });
    assert.equal(r.json.superseded, 'ADR-001');
    const list = (await api('GET', '/api/decisions')).json.decisions;
    const old = list.find((d) => d.number === 1);
    assert.equal(old.status, 'superseded');
    assert.equal(old.superseded_by_number, 2);
    assert.match(fs.readFileSync(path.join(root, 'docs/adr/001-use-postgresql-for-invoices.md'), 'utf8'), /\*\*Status:\*\* superseded/);
    assert.deepEqual((await api('GET', '/api/project')).json.stack, ['CockroachDB']);
    assert.equal((await decide({ title: 'again', decision: 'y', rationale: 'z', supersedes: 1 })).status, 400, 'already superseded');
  });

  let qid1;
  await t.test('a non-blocking question returns at once and records a provisional decision', async () => {
    const r = await ask({ title: 'Cursor or page pagination?', options: [{ id: 'cursor', label: 'Cursor' }, { id: 'page', label: 'Page number', detail: 'Simple but drifts' }], recommended: 'cursor', blocking: false });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.blocking_ids, []);
    assert.equal(r.json.assumed[0].using_label, 'Cursor');
    qid1 = r.json.question_ids[0];
    const qid = qid1;
    const dec = (await api('GET', '/api/decisions')).json.decisions.find((d) => d.question_id === qid);
    assert.equal(dec.status, 'provisional');
    assert.equal(dec.decision, 'Go with Cursor');
    assert.equal(fs.readdirSync(path.join(root, 'docs/adr')).length, 3);
    assert.equal((await api('GET', '/api/artifacts')).json.artifacts.find((a) => a.id === dec.artifact_id).status, 'needs_review');
    assert.equal((daemon.store.getSession(daemon.store.sessionByClaudeId(A).id)).status !== 'waiting_on_user', true, 'a non-blocking question does not stall the session');
  });

  await t.test('Change: the answer differs, the decision becomes the user\'s, Claude learns on get_answers', async () => {
    const qid = qid1;
    {
      const a = await api('POST', `/api/questions/${qid}/answer`, { answer: 'page', note: 'our clients cannot do cursors' });
      assert.equal(a.status, 200, a.text);
      const d2 = (await api('GET', '/api/decisions')).json.decisions.find((d) => d.question_id === qid);
      assert.equal(d2.status, 'accepted');
      assert.equal(d2.decision, 'Go with Page number');
      assert.equal(d2.decided_by, 'user');
      const got = (await api('POST', '/internal/answers', { mcp_session_id: A, args: {} })).json.answers;
      assert.equal(got.length, 1);
      assert.equal(got[0].changed, true);
      assert.equal(got[0].answer, 'page');
      assert.equal(got[0].note, 'our clients cannot do cursors');
      assert.deepEqual((await api('POST', '/internal/answers', { mcp_session_id: A, args: {} })).json.answers, [], 'read once');
    }
  });

  await t.test('Keep it: same answer, decision accepted, changed false', async () => {
    const r = await ask({ title: 'Soft delete?', kind: 'yes_no', recommended: 'yes', blocking: false });
    const qid = r.json.question_ids[0];
    const a = await api('POST', `/api/questions/${qid}/answer`, { keep: true });
    assert.equal(a.status, 200, a.text);
    assert.equal(a.json.question.decided_by, 'user');
    const got = (await api('POST', '/internal/answers', { mcp_session_id: A, args: {} })).json.answers;
    assert.equal(got[0].changed, false);
    assert.equal((await api('GET', '/api/decisions')).json.decisions.find((d) => d.question_id === qid).status, 'accepted');
  });

  await t.test('no more than 3 non-blocking questions open at once', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await ask({ title: `Cheap choice ${i}?`, kind: 'yes_no', recommended: 'no', blocking: false })).status, 200);
    const r = await ask({ title: 'One too many?', kind: 'yes_no', recommended: 'no', blocking: false });
    assert.equal(r.status, 400);
    assert.match(r.json.errors.join(' '), /At most 3 non-blocking/);
  });
});
