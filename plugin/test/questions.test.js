'use strict';
// ask_user validation, answer validation and what Claude gets back.

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeAsk, normalizeAnswer, resultForClaude, ValidationError } = require('../src/questions');

const DB_Q = {
  kind: 'single_choice',
  title: 'Which database should invoices live in?',
  body: 'Invoices need unique numbers per merchant.',
  options: [
    { id: 'pg', label: 'PostgreSQL', detail: 'Unique constraints, transactions' },
    { id: 'mysql', label: 'MySQL', detail: 'Same guarantees' },
  ],
  recommended: 'pg',
  context: { artifact_path: 'docs/design-doc.md', section: 'Storage' },
};

test('accepts the design doc example', () => {
  const [q] = normalizeAsk(DB_Q);
  assert.equal(q.kind, 'single_choice');
  assert.equal(q.recommended, 'pg');
  assert.equal(q.on_timeout, 'keep_waiting');
  assert.equal(q.timeout_seconds, null);
  assert.deepEqual(q.context, { artifact_path: 'docs/design-doc.md', section: 'Storage' });
});

test('string options become {id, label}; a label works as recommended', () => {
  const [q] = normalizeAsk({ title: 'Which DB?', options: ['PostgreSQL', 'MySQL'], recommended: 'PostgreSQL' });
  assert.deepEqual(q.options.map((o) => o.id), ['postgresql', 'mysql']);
  assert.equal(q.recommended, 'postgresql');
});

test('rejects calls Claude must fix, with every error listed', () => {
  assert.throws(() => normalizeAsk({ title: 'Which DB?', options: ['pg', 'mysql'] }), /recommended is required/);
  assert.throws(() => normalizeAsk({ title: 'Which DB?', options: ['pg'], recommended: 'pg' }), /at least 2/);
  assert.throws(() => normalizeAsk({ options: ['a', 'b'], recommended: 'a' }), /title is required/);
  assert.throws(() => normalizeAsk({ ...DB_Q, recommended: 'oracle' }), /not one of the option ids/);
  assert.equal(normalizeAsk({ ...DB_Q, blocking: false })[0].blocking, false);
  assert.throws(() => normalizeAsk({ title: 'x', kind: 'free_text', blocking: false }), /recommended is required for a non-blocking/);
  assert.throws(() => normalizeAsk({ questions: [DB_Q, DB_Q, DB_Q, DB_Q, DB_Q] }), /at most 4/);
  try {
    normalizeAsk({ kind: 'nope', options: 'x' });
  } catch (err) {
    assert.ok(err instanceof ValidationError);
    assert.ok(err.errors.length >= 2);
  }
});

test('yes_no gets Yes/No options; timeout defaults to use_recommended', () => {
  const [q] = normalizeAsk({ kind: 'yes_no', title: 'Cursor pagination?', recommended: true, timeout_seconds: 60 });
  assert.deepEqual(q.options.map((o) => o.id), ['yes', 'no']);
  assert.equal(q.recommended, 'yes');
  assert.equal(q.on_timeout, 'use_recommended');
  assert.equal(q.timeout_seconds, 60);
});

test('up to 4 related questions per call', () => {
  const qs = normalizeAsk({ questions: [DB_Q, { kind: 'free_text', title: 'Anything else?' }] });
  assert.equal(qs.length, 2);
  assert.equal(qs[1].kind, 'free_text');
});

test('answers are validated against the question', () => {
  const [q] = normalizeAsk(DB_Q);
  q.options = q.options; // shape as stored
  assert.deepEqual(normalizeAnswer(q, { answer: 'pg', note: ' team runs MySQL ' }), { answer: 'pg', decided_by: 'user', note: 'team runs MySQL' });
  assert.throws(() => normalizeAnswer(q, { answer: 'oracle' }), /answer must be one of/);
  assert.deepEqual(normalizeAnswer(q, { let_claude_decide: true }), { answer: 'pg', decided_by: 'claude', note: null });

  const [multi] = normalizeAsk({ kind: 'multi_choice', title: 'Channels?', options: ['email', 'whatsapp', 'sms'], recommended: ['email'] });
  assert.deepEqual(normalizeAnswer(multi, { answer: ['sms', 'email'] }).answer, ['email', 'sms'], 'kept in option order');
  assert.throws(() => normalizeAnswer(multi, { answer: [] }), /at least one/);

  const [free] = normalizeAsk({ kind: 'free_text', title: 'Who is on call?' });
  assert.equal(normalizeAnswer(free, { answer: 'Payments team' }).answer, 'Payments team');
  assert.throws(() => normalizeAnswer(free, { answer: '  ' }), /empty/);
});

test('result for Claude matches the design doc shape', () => {
  const q = {
    id: 'q_1', title: 'Which database?', kind: 'single_choice', status: 'answered',
    options: [{ id: 'pg', label: 'PostgreSQL' }, { id: 'mysql', label: 'MySQL' }],
    answer: 'pg', note: 'team already runs MySQL on infra', decided_by: 'user', on_timeout: 'keep_waiting',
  };
  assert.deepEqual(resultForClaude(q), {
    question_id: 'q_1', title: 'Which database?', status: 'answered', answer: 'pg', answer_label: 'PostgreSQL',
    note: 'team already runs MySQL on infra', decided_by: 'user',
  });
  assert.deepEqual(resultForClaude({ ...q, status: 'open' }), { question_id: 'q_1', title: 'Which database?', status: 'open' });
  const skipped = resultForClaude({ ...q, status: 'timed_out', answer: null, note: null, decided_by: 'claude', on_timeout: 'skip' });
  assert.equal(skipped.answer, null);
  assert.equal(skipped.timeout_action, 'skip');
});
