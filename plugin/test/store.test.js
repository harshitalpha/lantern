'use strict';
// Layer 1: lantern.db.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { tmpProject } = require('./helpers');
const { Store, labelFor } = require('../src/store');

function freshStore() {
  const root = tmpProject();
  fs.mkdirSync(path.join(root, '.lantern'));
  const store = new Store(path.join(root, '.lantern', 'lantern.db'));
  store.ensureProject({ id: 'p1', name: 'invoice-service', root });
  return store;
}

test('session labels run A..Z then AA', () => {
  assert.equal(labelFor(0), 'Session A');
  assert.equal(labelFor(1), 'Session B');
  assert.equal(labelFor(25), 'Session Z');
  assert.equal(labelFor(26), 'Session AA');
});

test('project row: derived values, then user overrides win until cleared', () => {
  const s = freshStore();
  let p = s.getProject();
  assert.equal(p.name, 'invoice-service');
  assert.equal(p.summary, null);
  assert.equal(p.phase, null);
  assert.deepEqual(p.stack, []);

  p = s.patchProjectOverrides({ summary: 'Invoices for B2B merchants.', phase: 'design', stack: ['Go 1.23'] });
  assert.equal(p.summary, 'Invoices for B2B merchants.');
  assert.equal(p.phase, 'design');
  assert.deepEqual(p.stack, ['Go 1.23']);

  p = s.patchProjectOverrides({ summary: null });
  assert.equal(p.summary, null, 'clearing an override falls back to the derived value');
  assert.equal(p.phase, 'design', 'other overrides stay');
});

test('phase is derived from the earliest phase with unfinished plan tasks', () => {
  const s = freshStore();
  const ins = s.db.prepare('INSERT INTO progress_items (id, phase, title, status, updated_at) VALUES (?, ?, ?, ?, ?)');
  ins.run('t1', 'intent', 'PRD', 'done', new Date().toISOString());
  ins.run('t2', 'design', 'HLD', 'in_progress', new Date().toISOString());
  ins.run('t3', 'build', 'Scaffold', 'todo', new Date().toISOString());
  assert.equal(s.getProject().phase, 'design');
});

test('question lifecycle: create, list open blocking first, resolve exactly once', () => {
  const s = freshStore();
  const sess = s.createSession({ claude_session_id: 'c1', claude_pid: 111 });
  const q = s.createQuestion({
    session_id: sess.id, kind: 'single_choice', title: 'Which database?',
    options: [{ id: 'pg', label: 'PostgreSQL' }, { id: 'mysql', label: 'MySQL' }], recommended: 'pg',
    context: { artifact_path: 'docs/design-doc.md', section: 'Storage' },
  });
  assert.equal(q.status, 'open');
  assert.equal(q.recommended, 'pg');
  assert.equal(q.session_label, 'Session A');
  assert.deepEqual(q.context, { artifact_path: 'docs/design-doc.md', section: 'Storage' });
  assert.equal(s.listQuestions({ status: 'open' }).length, 1);
  assert.equal(s.openBlockingForSession(sess.id).length, 1);

  const done = s.resolveQuestion(q.id, { status: 'answered', answer: 'pg', note: 'fine', decided_by: 'user' });
  assert.equal(done.status, 'answered');
  assert.equal(done.answer, 'pg');
  assert.equal(s.resolveQuestion(q.id, { status: 'answered', answer: 'mysql', decided_by: 'user' }), null, 'second answer is refused');
  assert.equal(s.getQuestion(q.id).answer, 'pg');
  assert.equal(s.listQuestions({ status: 'open' }).length, 0);
  assert.equal(s.listQuestions({ status: 'answered' })[0].id, q.id);
});

test('due questions are the open ones past their deadline', () => {
  const s = freshStore();
  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 60000).toISOString();
  const a = s.createQuestion({ kind: 'yes_no', title: 'A?', options: [], recommended: 'yes', deadline_at: past });
  s.createQuestion({ kind: 'yes_no', title: 'B?', options: [], recommended: 'yes', deadline_at: future });
  s.createQuestion({ kind: 'yes_no', title: 'C?', options: [], recommended: 'yes' });
  assert.deepEqual(s.dueQuestions(new Date().toISOString()), [a.id]);
});

test('sessions: latest live session for a claude pid', () => {
  const s = freshStore();
  const a = s.createSession({ claude_session_id: 'c1', claude_pid: 500 });
  assert.equal(s.latestLiveSessionForPid(500).id, a.id);
  s.updateSession(a.id, { status: 'ended' });
  assert.equal(s.latestLiveSessionForPid(500), null);
  const b = s.createSession({ claude_session_id: 'c2', claude_pid: 500 });
  assert.equal(s.latestLiveSessionForPid(500).id, b.id);
  assert.equal(b.label, 'Session B');
});

test('events are listed newest first and filter by type prefix', () => {
  const s = freshStore();
  s.logEvent('session.joined', null, { text: 'Joined' });
  s.logEvent('question.asked', null, { text: 'Asked' });
  s.logEvent('question.answered', null, { text: 'Answered' });
  assert.deepEqual(s.listEvents().map((e) => e.payload.text), ['Answered', 'Asked', 'Joined']);
  assert.deepEqual(s.listEvents({ type: 'question' }).map((e) => e.type), ['question.answered', 'question.asked']);
});
