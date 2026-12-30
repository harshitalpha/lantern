#!/usr/bin/env node
'use strict';
// Browser end-to-end for v1 (artifacts and review). Two fake Claude sessions
// publish documents; headless Chrome opens the real dashboard and runs the
// whole review loop: select text, comment, Send to Claude, approve, history,
// restore. The "Claude" side is played through the same internal API the real
// MCP server uses. Screenshots land in screenshots/v1.
//
//   node test/browser-e2e-v1.js [--out <dir>]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ensureSetup } = require('../src/paths');
const { ensureDaemon, call, findDaemon } = require('../src/client');
const { launchChrome, until, sleep } = require('./cdp');

const outArg = process.argv.indexOf('--out');
const OUT = path.resolve(outArg > 0 ? process.argv[outArg + 1] : path.join(__dirname, '..', '..', 'screenshots', 'v1'));
const A = 'e2e-session-a';
const B = 'e2e-session-b';

const guide = { must_read: ['Invoice ops'], skim: ['Write APIs'], skip: ['Read APIs'] };
const apiSpec = (n) => ({
  path: 'docs/engineering/api-spec.md',
  kind: 'free', category: 'engineering',
  title: 'API spec',
  header: {
    summary: n === 1 ? '12 APIs grouped into Read and Write operations.' : n === 2 ? '14 APIs grouped Read / Write / Invoice ops, with idempotency keys.' : '15 APIs: bulk send added to Invoice ops.',
    needs_input: n === 3 ? ['Cursor or page pagination on ListInvoices?'] : [],
    changes: n === 1 ? [] : n === 2 ? ['New group: Invoice ops', 'Idempotency key on all Write APIs'] : ['BulkSendInvoices added'],
  },
  reading_guide: guide,
  body: [
    '# API spec', '', 'All APIs are JSON over HTTPS.', '',
    '## Read APIs', '', 'GetInvoice returns one invoice. ListInvoices returns a page of invoices.', '',
    '## Write APIs', '', 'CreateInvoice creates a draft.', n >= 2 ? ' Every write takes an `Idempotency-Key` header.' : '', '',
    ...(n >= 2 ? ['## Invoice ops', '', 'SendInvoice sends a finalized invoice and emits `invoice.sent`.', 'VoidInvoice voids an unpaid invoice.', ''] : []),
    ...(n >= 3 ? ['## Bulk send', '', 'BulkSendInvoices POST /v1/invoices/bulk-send sends up to 500 invoices.', ''] : []),
  ].join('\n'),
});

async function main() {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lantern-e2e-v1-'));
  const root = path.join(base, 'invoice-service');
  fs.cpSync(path.join(__dirname, 'fixtures', 'sample-project'), root, { recursive: true });
  process.env.LANTERN_PORT = '';
  ensureSetup(root);
  const conn = await ensureDaemon(root);
  console.log(`project: ${root}\ndashboard: ${conn.url}`);

  const claude = (who) => ({
    publish: (args) => call(conn, 'POST', '/internal/artifacts/publish', { args, mcp_session_id: who }),
    inbox: async () => (await call(conn, 'POST', '/internal/inbox', { mcp_session_id: who })).messages,
    reply: (args) => call(conn, 'POST', '/internal/comments/reply', { args, mcp_session_id: who }),
  });
  const a = claude(A);
  const b = claude(B);

  const prd = await a.publish({
    path: 'docs/product/prd.md', kind: 'free', category: 'product', title: 'PRD',
    header: { summary: 'Merchants need GST-compliant invoices created, sent and reconciled without manual spreadsheets.', needs_input: [], changes: [] },
    reading_guide: { must_read: ['Goals'], skim: ['Problem'], skip: [] },
    body: '# PRD\n\n## Problem\n\nB2B merchants raise invoices by hand and reconcile payments in spreadsheets at month end.\n\n## Goals\n\nCreate and send an invoice in under a minute.\nAuto-match payments to invoices.\nGST-compliant numbering per merchant.\n\n## Non-goals\n\nAccounting ledgers, tax filing, multi-currency.\n',
  });
  await call(conn, 'POST', `/api/artifacts/${prd.artifact_id}/approve`, {});
  const spec = await a.publish(apiSpec(1));
  await b.publish({
    path: 'docs/engineering/flow.html', kind: 'free', category: 'engineering', title: 'Invoice flow',
    header: { summary: 'Create, send and pay sequence as a page.', needs_input: [], changes: [] },
    reading_guide: { must_read: [], skim: ['Everything'], skip: [] },
    body: '<!doctype html><body style="font:16px system-ui;padding:24px"><h1>Create → send → pay</h1><ol><li>Merchant creates a draft</li><li>Customer receives it</li><li>Payment is matched</li></ol><script>document.body.style.background="#FFF8E7"</script></body>',
  });
  await a.publish({
    path: 'docs/data/schema.md', kind: 'free', category: 'data', title: 'Data schema',
    header: { summary: 'Invoices, line items, numbering sequences and an outbox.', needs_input: ['Soft delete or archive flag on invoices?'], changes: [] },
    reading_guide: { must_read: ['invoices'], skim: [], skip: ['outbox'] },
    body: '# Data schema\n\n## invoices\n\nid, merchant_id, number, status.\n\n## outbox\n\nid, topic, payload.\n',
  });

  // Session A already has the PRD approval waiting; read it so later checks see only new messages.
  const early = await a.inbox();
  if (early.length !== 1 || early[0].channel !== 'approval') throw new Error(`expected the PRD approval, got ${JSON.stringify(early)}`);

  const chrome = await launchChrome(OUT);
  if (!chrome) { console.log('SKIPPED: no Chrome/Chromium found (set CHROME_PATH)'); await call(conn, 'POST', '/internal/shutdown', {}).catch(() => {}); return; }
  const { cdp } = chrome;
  const must = async (expr, what, ms) => until(() => cdp.eval(expr), what, ms);
  const click = (sel) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ${sel.replace(/'/g, '')}'); el.click(); return true; })()`);
  const fill = (sel, text) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  // Selects text inside the rendered document the way a mouse drag would.
  const select = (text) => cdp.eval(`(() => {
    const doc = document.getElementById('doc');
    const w = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const i = n.data.indexOf(${JSON.stringify(text)});
      if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + ${text.length});
        const s = getSelection(); s.removeAllRanges(); s.addRange(r); document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); return true; }
    }
    throw new Error('text not found: ' + ${JSON.stringify(text)});
  })()`);

  try {
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: conn.url });
    await loaded;

    // 1. Overview lists the artifacts; Artifacts groups them by category.
    await must("document.querySelectorAll('.art-row').length === 4", 'four artifacts on the Overview');
    await click('[data-tab=artifacts]');
    await must("document.querySelectorAll('.art-card').length === 4", 'four artifact cards');
    const heads = await cdp.eval("[...document.querySelectorAll('.cat-head h2')].map((h) => h.textContent).join(',')");
    if (heads !== 'Product,Engineering,Data') throw new Error(`categories: ${heads}`);
    if (!(await cdp.eval("document.body.textContent.includes('Needs your input: Soft delete or archive flag on invoices?')"))) throw new Error('needs_input missing from the card');
    await cdp.shot('01-artifacts-by-category.png');
    await click('[data-action=filter-artifacts][data-cat=data]');
    if ((await cdp.eval("document.querySelectorAll('.art-card').length")) !== 1) throw new Error('category filter');
    await click('[data-action=filter-artifacts][data-cat=all]');

    // 2. Open the API spec: header, reading guide, body.
    await cdp.eval(`location.hash = '#artifact/${spec.artifact_id}'`);
    await must("!!document.querySelector('#doc h2')", 'the document body');
    const summary = await cdp.eval("document.querySelector('.hdr h1').textContent");
    if (!summary.startsWith('12 APIs')) throw new Error(`header summary: ${summary}`);
    if (!(await cdp.eval("!!document.querySelector('.g-skip')"))) throw new Error('reading guide missing');
    await cdp.shot('02-viewer-view.png');

    // 3. Select text -> Comment -> Save. The comment is pending, the text highlighted.
    await select('GetInvoice returns one invoice');
    await must("!document.getElementById('sel-pop').hidden", 'the selection popover');
    await cdp.shot('03-select-to-comment.png');
    await cdp.eval("document.querySelector('#sel-pop [data-pop=comment]').click()");
    await must("document.querySelector('.qmark') && document.querySelector('.qmark').textContent.includes('GetInvoice returns one invoice')", 'quote in the composer');
    await fill('#comment-text', 'Read APIs should also say which fields are returned.');
    await click('[data-action=save-comment]');
    await must("document.querySelectorAll('.thread.th-pending').length === 1", 'a pending comment');
    await must("document.querySelectorAll('mark.cmark').length >= 1", 'the commented text highlighted');
    // A whole-page comment (nothing selected).
    await fill('#comment-text', 'Please add an errors section.');
    await click('[data-action=save-comment]');
    await must("document.querySelectorAll('.thread.th-pending').length === 2", 'two pending comments');
    const sendLabel = await cdp.eval("document.querySelector('[data-action=send-page]').textContent");
    if (sendLabel !== 'Send to Claude (2)') throw new Error(`send button: ${sendLabel}`);
    if ((await a.inbox()).length) throw new Error('pending comments must not reach Claude');
    await cdp.shot('04-pending-comments.png');

    // 4. Send to Claude: one batch reaches the publishing session only.
    await click('[data-action=send-page]');
    await must("!!document.querySelector('.sent') && document.querySelectorAll('.thread.th-sent').length === 2", 'comments marked sent');
    if ((await b.inbox()).length) throw new Error('session B must not get session A\'s comments');
    const batch = await a.inbox();
    if (batch.length !== 1 || batch[0].comments.length !== 2) throw new Error(`session A inbox: ${JSON.stringify(batch)}`);
    await must("document.querySelectorAll('.thread.th-sent .cstatus')[0].textContent === 'Delivered to Claude'", 'delivered status');
    await cdp.shot('05-sent-to-claude.png');
    console.log('  session A received the batch; session B did not');

    // 5. Claude replies, resolves and republishes; the open page updates live.
    await a.reply({ comment_id: batch[0].comments[0].comment_id, body: 'Added a Returns line to each Read API.', resolve: true });
    const v2 = await a.publish(apiSpec(2));
    if (v2.version !== 2) throw new Error('expected v2');
    await must("document.querySelector('.hdr h1').textContent.startsWith('14 APIs')", 'the viewer to show v2 live');
    await must("document.querySelectorAll('.reply').length === 1 && document.querySelectorAll('.thread.th-resolved').length === 1", 'Claude\'s reply and the resolved thread');
    await cdp.shot('06-claude-republished-v2.png');

    // 6. Approve v2.
    await click('[data-action=approve]');
    await must("document.querySelector('.vbar .status').textContent === 'Approved'", 'approved status');
    const approval = await a.inbox();
    if (approval.length !== 1 || !/approved docs\/engineering\/api-spec\.md v2/.test(approval[0].body)) throw new Error(`approval message: ${JSON.stringify(approval)}`);
    await cdp.shot('07-approved-v2.png');

    // 7. A later edit arrives as a draft; the user restores v1 from History.
    await a.publish(apiSpec(3));
    await must("document.querySelector('.hdr h1').textContent.startsWith('15 APIs') && document.querySelector('.vbar .status').textContent === 'Draft'", 'v3 as a draft');
    await click('[data-action=viewer-tab][data-vtab=history]');
    await must("document.querySelectorAll('.ver').length === 3", 'three versions in History');
    await click('.ver[data-version="1"]');
    await must("!!document.querySelector('.restore')", 'the restore panel');
    await fill('#restore-reason', 'Bulk send belongs in a separate batch service, not this API');
    await cdp.shot('08-history-and-restore.png');
    await click('[data-action=restore]');
    await must("document.querySelectorAll('.ver').length === 4 || !!document.querySelector('.sent')", 'restored version');
    await must("document.querySelector('.hdr h1') || document.querySelectorAll('.ver').length === 4", 'viewer after restore');
    const rollback = await a.inbox();
    if (rollback.length !== 1 || !/Rollback: the user restored .* to v1; it is now published as v4/.test(rollback[0].body)
      || !/Bulk send belongs in a separate batch service/.test(rollback[0].body) || !/Do not reintroduce/.test(rollback[0].body)) {
      throw new Error(`rollback message: ${JSON.stringify(rollback)}`);
    }
    const onDisk = fs.readFileSync(path.join(root, 'docs/engineering/api-spec.md'), 'utf8');
    if (onDisk.includes('Bulk send') || onDisk.includes('Invoice ops')) throw new Error('file on disk should be v1 again');
    console.log('  restore: v4 = v1, session A got the rollback message with the reason');

    // 8. Diff tab, Source tab.
    await click('[data-action=viewer-tab][data-vtab=diff]');
    await must("document.querySelectorAll('.dsec').length >= 1", 'a diff');
    await cdp.shot('09-diff.png');
    await click('[data-action=viewer-tab][data-vtab=source]');
    await must("document.querySelector('.source') && document.querySelector('.source').textContent.startsWith('# API spec')", 'source');

    // 9. HTML in a sandboxed frame, no text selection, whole-page comment.
    await click('[data-action=tab][data-tab=artifacts]');
    await must("document.querySelectorAll('.art-card').length === 4", 'cards again');
    await cdp.eval("[...document.querySelectorAll('.art-card')].find((c) => c.textContent.includes('flow.html')).click()");
    await must("!!document.querySelector('iframe.frame')", 'the sandboxed frame');
    const sandbox = await cdp.eval("document.querySelector('iframe.frame').getAttribute('sandbox')");
    if (sandbox !== 'allow-scripts') throw new Error(`frame sandbox: ${sandbox}`);
    await cdp.shot('10-html-in-sandboxed-frame.png');

    console.log('\nBROWSER E2E v1 PASSED');
  } finally {
    chrome.close();
    const c = await findDaemon(root);
    if (c) await call(c, 'POST', '/internal/shutdown', {}).catch(() => {});
    await sleep(200);
  }
}

main().catch((err) => { console.error(`\nBROWSER E2E v1 FAILED: ${err.stack || err.message}`); process.exit(1); });
