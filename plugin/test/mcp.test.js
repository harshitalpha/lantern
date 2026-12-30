'use strict';
// Layer 5: the MCP server over real stdio, as Claude Code drives it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpProject, stopDaemonIn, until, sleep } = require('./helpers');
const { McpClient } = require('./mcp-client');
const { findDaemon, call } = require('../src/client');

const ASK = {
  kind: 'single_choice',
  title: 'Which database should invoices live in?',
  body: 'Invoices need unique numbers per merchant and month-end reconciliation queries.',
  options: [
    { id: 'pg', label: 'PostgreSQL', detail: 'Unique constraints, transactions, SQL for reconciliation' },
    { id: 'mysql', label: 'MySQL', detail: 'Same guarantees; pick if the team already runs it' },
  ],
  recommended: 'pg',
  context: { artifact_path: 'docs/design-doc.md', section: 'Storage' },
};

const ENV = { CLAUDE_CODE_SESSION_ID: 'mcp-test-session', LANTERN_ASK_HOLD_SECONDS: '1.5' };

async function openQuestion(root) {
  const conn = await until(() => findDaemon(root));
  const q = await until(async () => (await call(conn, 'GET', '/api/questions?status=open')).questions[0]);
  return { conn, q };
}

test('MCP server: tools, lazy setup, blocking ask_user answered in the "browser"', async (t) => {
  const root = tmpProject('invoice-service');
  const mcp = new McpClient({ cwd: root, env: ENV });
  t.after(async () => { await mcp.close(); await stopDaemonIn(root); });

  const init = await mcp.initialize();
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.equal(init.serverInfo.name, 'lantern');
  assert.match(init.instructions, /ask_user/);
  const tools = await mcp.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ['ask_user', 'check_inbox', 'describe_tests', 'get_answers', 'get_feedback', 'get_project_context', 'list_templates', 'publish_artifact', 'record_decision', 'reply_comment', 'update_progress', 'wait_for_answer']);

  await t.test('get_project_context in a fresh folder creates nothing', async () => {
    const r = await mcp.callTool('get_project_context');
    assert.equal(r.isError, false);
    assert.equal(r.data.set_up, false);
    assert.equal(r.data.project.name, 'invoice-service');
    assert.equal(fs.existsSync(path.join(root, '.lantern')), false);
  });

  await t.test('an invalid ask_user is an error Claude can fix, and still creates nothing', async () => {
    const r = await mcp.callTool('ask_user', { title: 'Which DB?', options: ['pg', 'mysql'] });
    assert.equal(r.isError, true);
    assert.match(r.text, /recommended is required/);
    assert.equal(fs.existsSync(path.join(root, '.lantern')), false);
  });

  await t.test('first blocking ask_user creates .lantern/, the answer comes back with the note', async () => {
    const asking = mcp.callTool('ask_user', ASK, { progressToken: 'p1' });
    const { conn, q } = await openQuestion(root);
    assert.ok(fs.existsSync(path.join(root, '.lantern', 'lantern.json')));
    assert.equal(q.title, ASK.title);
    assert.equal(q.session_label, 'Session A');
    await call(conn, 'POST', `/api/questions/${q.id}/answer`, { answer: 'mysql', note: 'team already runs MySQL on infra' });
    const r = await asking;
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data, {
      question_id: q.id, title: ASK.title, status: 'answered', answer: 'mysql', answer_label: 'MySQL',
      note: 'team already runs MySQL on infra', decided_by: 'user',
    });
  });

  await t.test('no answer within the hold: "waiting", then wait_for_answer gets it', async () => {
    const r = await mcp.callTool('ask_user', { ...ASK, title: 'How should merchants authenticate?' });
    assert.equal(r.data.status, 'waiting');
    assert.match(r.data.next_step, /wait_for_answer/);
    const [id] = r.data.question_ids;
    const conn = await findDaemon(root);
    const again = mcp.callTool('wait_for_answer', { question_ids: [id] });
    await sleep(200);
    await call(conn, 'POST', `/api/questions/${id}/answer`, { let_claude_decide: true });
    const w = await again;
    assert.equal(w.data.status, 'answered');
    assert.equal(w.data.decided_by, 'claude');
    assert.equal(w.data.answer, 'pg');
  });

  await t.test('several related questions in one call', async () => {
    const asking = mcp.callTool('ask_user', {
      questions: [
        { kind: 'yes_no', title: 'Cursor pagination on ListInvoices?', recommended: 'yes' },
        { kind: 'multi_choice', title: 'Send invoices over?', options: ['Email', 'WhatsApp', 'SMS'], recommended: ['email'] },
      ],
    });
    const conn = await findDaemon(root);
    const open = await until(async () => {
      const qs = (await call(conn, 'GET', '/api/questions?status=open')).questions;
      return qs.length === 2 ? qs : null;
    });
    await call(conn, 'POST', `/api/questions/${open[0].id}/answer`, { answer: 'no' });
    await call(conn, 'POST', `/api/questions/${open[1].id}/answer`, { answer: ['email', 'whatsapp'] });
    let r = await asking;
    // Depending on timing the first call may return "waiting"; Claude would then call wait_for_answer.
    if (r.data.status === 'waiting') r = await mcp.callTool('wait_for_answer', { question_ids: r.data.question_ids });
    assert.equal(r.data.status, 'answered');
    assert.deepEqual(r.data.answers.map((a) => a.answer), ['no', ['email', 'whatsapp']]);
    assert.deepEqual(r.data.answers[1].answer_label, ['Email', 'WhatsApp']);
  });

  await t.test('get_project_context now reports the project and the dashboard URL', async () => {
    const r = await mcp.callTool('get_project_context');
    assert.equal(r.data.set_up, true);
    assert.match(r.data.dashboard_url, /^http:\/\/localhost:\d+\/\?t=/);
    assert.equal(r.data.session.label, 'Session A');
    assert.deepEqual(r.data.open_questions, []);
  });

  await t.test('a cancelled call gets no response and leaves the question open', async () => {
    const id = 9001;
    let answered = false;
    mcp.request('tools/call', { name: 'ask_user', arguments: { ...ASK, title: 'Cancelled?' } }, { id }).then(() => { answered = true; });
    await until(async () => (await call(await findDaemon(root), 'GET', '/api/questions?status=open')).questions.length === 1);
    mcp.notify('notifications/cancelled', { requestId: id, reason: 'user pressed Esc' });
    await sleep(2000);
    assert.equal(answered, false);
    const open = (await call(await findDaemon(root), 'GET', '/api/questions?status=open')).questions;
    assert.equal(open.length, 1);
    await call(await findDaemon(root), 'POST', `/api/questions/${open[0].id}/answer`, { answer: 'pg' });
  });
});

test('MCP server lists no tools where Lantern is off, or where the project has its own setup', async (t) => {
  const off = tmpProject();
  fs.writeFileSync(path.join(off, '.lantern-off'), 'off\n');
  const a = new McpClient({ cwd: off });
  t.after(() => a.close());
  await a.initialize();
  assert.deepEqual(await a.listTools(), []);

  const own = tmpProject();
  fs.writeFileSync(path.join(own, '.mcp.json'), JSON.stringify({ mcpServers: { lantern: { command: 'lantern' } } }));
  const b = new McpClient({ cwd: own, source: 'plugin' });
  const c = new McpClient({ cwd: own, source: 'project' });
  t.after(() => Promise.all([b.close(), c.close()]));
  await b.initialize();
  await c.initialize();
  assert.deepEqual(await b.listTools(), [], 'global copy steps aside');
  assert.equal((await c.listTools()).length, 12, 'project copy serves the tools');
});

test('MCP server: publish_artifact, then the dashboard review comes back through check_inbox', async (t) => {
  const root = tmpProject('invoice-service');
  const mcp = new McpClient({ cwd: root, env: ENV });
  t.after(async () => { await mcp.close(); await stopDaemonIn(root); });
  await mcp.initialize();

  const args = {
    path: 'docs/design-doc.md',
    kind: 'free',
    category: 'engineering',
    title: 'Design doc',
    header: { summary: 'Invoices live in Postgres behind one service.', needs_input: [], changes: [] },
    reading_guide: { must_read: ['Storage'], skim: [], skip: ['Appendix'] },
    body: '# Design doc\n\n## Storage\n\nPostgres.\n',
  };

  await t.test('check_inbox in a fresh folder is empty and creates nothing', async () => {
    const r = await mcp.callTool('check_inbox');
    assert.equal(r.isError, false);
    assert.deepEqual(r.data.messages, []);
    assert.equal(fs.existsSync(path.join(root, '.lantern')), false);
  });

  await t.test('an invalid publish is an error Claude can fix and still creates nothing', async () => {
    const r = await mcp.callTool('publish_artifact', { ...args, header: { summary: 'One. Two sentences.' }, reading_guide: undefined });
    assert.equal(r.isError, true);
    assert.match(r.text, /one sentence/);
    assert.match(r.text, /reading_guide is required/);
    assert.equal(fs.existsSync(path.join(root, '.lantern')), false);
    assert.equal(fs.existsSync(path.join(root, 'docs')), false);
  });

  let published;
  await t.test('the first publish sets the folder up and writes the file', async () => {
    const r = await mcp.callTool('publish_artifact', args);
    assert.equal(r.isError, false, r.text);
    published = r.data;
    assert.equal(published.version, 1);
    assert.match(published.viewer_url, /#artifact\/art_/);
    assert.equal(fs.readFileSync(path.join(root, 'docs/design-doc.md'), 'utf8'), args.body);
    assert.ok(fs.existsSync(path.join(root, '.lantern', 'lantern.json')));
  });

  await t.test('comments sent from the browser arrive in check_inbox; replies resolve the thread', async () => {
    const conn = await findDaemon(root);
    const c = await call(conn, 'POST', `/api/artifacts/${published.artifact_id}/comments`, { anchor: { type: 'quote', text: 'Postgres' }, body: 'Why not MySQL?' });
    assert.deepEqual((await mcp.callTool('check_inbox')).data.messages, [], 'pending comments are not delivered');
    await call(conn, 'POST', `/api/pages/${published.artifact_id}/send`, {});
    const inbox = await mcp.callTool('check_inbox');
    assert.equal(inbox.data.messages.length, 1);
    assert.match(inbox.data.messages[0].body, /^\[lantern inbox\] Comment batch on docs\/design-doc\.md/);
    assert.equal(inbox.data.messages[0].comments[0].comment_id, c.comment.id);
    assert.deepEqual((await mcp.callTool('check_inbox')).data.messages, []);

    const fb = await mcp.callTool('get_feedback', { artifact_id: published.artifact_id });
    assert.equal(fb.data.comments[0].anchor.text, 'Postgres');
    const rep = await mcp.callTool('reply_comment', { comment_id: c.comment.id, body: 'Team runs Postgres.', resolve: true });
    assert.equal(rep.isError, false, rep.text);
    const bad = await mcp.callTool('reply_comment', { comment_id: 'c_nope', body: 'x' });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /no comment/);
  });
});
