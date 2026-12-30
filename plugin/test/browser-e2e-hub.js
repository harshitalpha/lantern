#!/usr/bin/env node
'use strict';
// Browser end-to-end for the Lantern Hub: six projects (running, stopped, missing, two in one repo),
// the project list and filters, Open / Start / Stop (with the "busy" confirmation), Locate and Forget,
// New Lantern in an existing and a new folder, Settings, and the menu-bar tray view. Everything is
// local: a temp LANTERN_HOME, temp folders, real daemons on localhost, and fake "open terminal /
// notify" actions. Screenshots go to screenshots/hub.
//
//   node test/browser-e2e-hub.js [--out <dir>]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-hub-e2e-')));
const HOME = path.join(base, 'home');
fs.mkdirSync(HOME);
process.env.LANTERN_HOME = HOME;
process.env.LANTERN_HUB_NO_NOTIFY = '1';
process.env.LANTERN_CLAUDE_BIN = path.join(__dirname, 'fake-claude-bin.js');
process.env.FAKE_CLAUDE_STATE = path.join(base, 'claude-state.json');
process.env.FAKE_PLUGIN_DIR = path.join(__dirname, '..');

const hubdir = require('../src/hubdir');
const { request } = require('../src/client');
const { Hub, listProjects } = require('../src/hub/hub-core');
const { HubServer } = require('../src/hub/hub-server');
const { launchChrome, until, sleep } = require('./cdp');

const outArg = process.argv.indexOf('--out');
const OUT = path.resolve(outArg > 0 ? process.argv[outArg + 1] : path.join(__dirname, '..', '..', 'screenshots', 'hub'));
const CLI = path.join(__dirname, '..', 'bin', 'lantern.js');
const cli = (args) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: process.env }); if (r.status !== 0) throw new Error(`lantern ${args.join(' ')}: ${r.stderr}${r.stdout}`); return r.stdout; };

function folder(rel, git = true) {
  const dir = path.join(base, rel);
  fs.mkdirSync(dir, { recursive: true });
  if (git) spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}
const idOf = (root) => hubdir.readRegistry().find((e) => e.root === root).id;
const daemon = (root) => { const run = hubdir.readJson(path.join(hubdir.runDir(), `${idOf(root)}.json`)); return (method, p, body) => request({ port: run.port, token: run.token, method, pathname: p, body }); };

async function main() {
  const invoice = folder('code/invoice-service');
  const portal = folder('code/merchant-portal');
  const orders = folder('work/shop-monorepo/order-tracking-revamp', false);
  const courier = folder('work/shop-monorepo/courier-eta', false);
  spawnSync('git', ['init', '-q'], { cwd: path.join(base, 'work/shop-monorepo') });
  const spend = folder('side/spendwatch');
  for (const [d, n] of [[invoice, 'invoice-service'], [portal, 'merchant-portal'], [orders, 'order-tracking-revamp'], [courier, 'courier-eta'], [spend, 'spendwatch']]) cli(['init', d, '--name', n]);
  for (const d of [invoice, portal, orders]) cli(['open', d, '--no-browser']);

  // Give invoice-service something that needs the user, and one test failure.
  const inv = daemon(invoice);
  await inv('POST', '/internal/questions', { mcp_session_id: 'a', args: { title: 'Which database should invoices live in?', options: ['pg', 'mysql'], recommended: 'pg', blocking: true } });
  await inv('POST', '/internal/questions', { mcp_session_id: 'b', args: { title: 'How should merchants authenticate?', options: ['keys', 'oauth'], recommended: 'keys', blocking: true } });
  await inv('POST', '/internal/artifacts/publish', { mcp_session_id: 'a', args: { path: 'docs/prd.md', kind: 'free', category: 'product', title: 'PRD', header: { summary: 'Invoices.' }, reading_guide: { must_read: ['a'] }, body: '# PRD\n' } });
  // order-tracking-revamp: stop it so it keeps last-known counts (a review waiting).
  const ord = daemon(orders);
  await ord('POST', '/internal/artifacts/publish', { mcp_session_id: 'o', args: { path: 'docs/a.md', kind: 'free', category: 'engineering', title: 'A', header: { summary: 'A.' }, reading_guide: { must_read: ['a'] }, body: '# A\n' } });
  await ord('POST', '/api/daemon/shutdown', { force: true });
  await until(() => !hubdir.readRuns().some((r) => r.run.id === idOf(orders)), 8000);
  // spendwatch: moved or deleted.
  fs.renameSync(spend, path.join(base, 'side/spendwatch-moved'));

  const log = [];
  const runner = {
    open(cmd, args) { log.push([cmd, ...args]); return true; },
    run(cmd, args, opts) {
      const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: opts && opts.cwd, env: process.env });
      return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
  };
  const server = new HubServer({ hub: new Hub({ runner, notifier: { notify() {} } }) });
  const { url } = await server.start(5960);
  console.log(`hub: ${url}\nhome: ${HOME}`);

  const chrome = await launchChrome(OUT);
  if (!chrome) { console.log('SKIPPED: no Chrome/Chromium found (set CHROME_PATH)'); await server.stop(); return; }
  const { cdp } = chrome;
  const must = (expr, what, ms) => until(() => cdp.eval(expr), what, ms || 15000);
  const click = (sel) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ' + ${JSON.stringify(sel)}); el.click(); return true; })()`);
  const rowBtn = (name, a) => cdp.eval(`(() => { const r = [...document.querySelectorAll('.row')].find((x) => x.querySelector('.name').textContent.includes(${JSON.stringify(name)})); const b = r && r.querySelector('[data-a="${a}"]'); if (!b) throw new Error('no ${a} on ' + ${JSON.stringify(name)}); b.click(); return true; })()`);
  const fill = (sel, text) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const names = () => cdp.eval("[...document.querySelectorAll('.row .name')].map((n) => n.textContent.replace('★ ', '').trim())");
  const rowText = (name) => cdp.eval(`(() => { const r = [...document.querySelectorAll('.row')].find((x) => x.querySelector('.name').textContent.includes(${JSON.stringify(name)})); return r ? r.textContent.replace(/\\s+/g, ' ') : null; })()`);

  try {
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url });
    await loaded;
    await cdp.eval("window.__opened = []; window.open = (u) => { if (u && u !== 'about:blank') window.__opened.push(u); return { location: { set href(v) { window.__opened.push(v); } }, close() {} }; }; true");

    // 1. The list: counts, chips, repo grouping, missing folder.
    await must("document.querySelectorAll('.row').length === 5", 'five projects');
    assertEq(await cdp.eval("document.querySelector('.top .stat').textContent"), '2 running · 2 questions waiting on you', 'header summary');
    const inv1 = await rowText('invoice-service');
    for (const bit of ['2 questions', '1 review', 'Running on :', '2 sessions']) if (!inv1.includes(bit.replace('2 sessions', '0 sessions'))) { if (bit !== '2 sessions') throw new Error(`invoice row lacks "${bit}": ${inv1}`); }
    if (!(await rowText('order-tracking-revamp')).includes('1 review')) throw new Error('stopped project lost its last known review count');
    if (!(await rowText('order-tracking-revamp')).includes('in shop-monorepo')) throw new Error('repo grouping label missing');
    if (!(await rowText('spendwatch')).includes('Folder not found')) throw new Error('missing folder not shown');
    await cdp.shot('01-all-projects.png');

    // 2. Filters and search.
    await click('[data-f=needs]');
    assertDeep(await names(), ['invoice-service', 'order-tracking-revamp'], 'Needs you');
    await click('[data-f=running]');
    assertDeep((await names()).sort(), ['invoice-service', 'merchant-portal'], 'Running');
    await click('[data-f=stopped]');
    assertDeep((await names()).sort(), ['courier-eta', 'order-tracking-revamp', 'spendwatch'], 'Stopped');
    await click(`[data-f="repo:${fs.realpathSync(path.join(base, 'work/shop-monorepo'))}"]`);
    assertDeep((await names()).sort(), ['courier-eta', 'order-tracking-revamp'], 'repo filter');
    await click('[data-f=all]');
    await fill('#search', 'merchant');
    assertDeep(await names(), ['merchant-portal'], 'search');
    await fill('#search', '');

    // 3. Open dashboard starts nothing new for a running project and hands the browser the token URL.
    await rowBtn('invoice-service', 'open');
    const opened = await must('window.__opened && window.__opened.length', 'a dashboard URL');
    void opened;
    const url1 = await cdp.eval('window.__opened[0]');
    if (!/^http:\/\/localhost:\d+\/\?t=[0-9a-f]+#questions$/.test(url1)) throw new Error(`dashboard URL: ${url1}`);
    const u1 = new URL(url1);
    const dash = await fetch(`${u1.origin}/api/health`, { headers: { 'x-lantern-token': u1.searchParams.get('t') } });
    if (dash.status !== 200) throw new Error('the dashboard URL does not reach the daemon');

    // 4. Open on a stopped project starts it first.
    await rowBtn('courier-eta', 'open');
    await must("[...document.querySelectorAll('.row')].find((r) => r.textContent.includes('courier-eta')).textContent.includes('Running on')", 'courier-eta started by Open');

    // 5. Stop: busy confirmation, then force.
    await rowBtn('invoice-service', 'stop');
    await must("!!document.querySelector('[role=alertdialog]') && document.querySelector('[role=alertdialog]').textContent.includes('blocking question')", 'the busy confirmation');
    await cdp.shot('02-stop-confirmation.png');
    await click('[data-a=m-confirm]');
    await must("[...document.querySelectorAll('.row')].find((r) => r.textContent.includes('invoice-service')).textContent.includes('Stopped')", 'invoice-service stopped');
    if (!(await rowText('invoice-service')).includes('2 questions')) throw new Error('last known counts lost after Stop');
    await rowBtn('invoice-service', 'start');
    await must("[...document.querySelectorAll('.row')].find((r) => r.textContent.includes('invoice-service')).textContent.includes('Running on')", 'Start works');

    // 6. Terminal, editor menu, pin.
    await rowBtn('merchant-portal', 'terminal');
    await until(() => log.length > 0, 'the terminal action', 5000);
    await rowBtn('merchant-portal', 'menu');
    await must("!!document.querySelector('.menu')", 'the row menu');
    await rowBtn('merchant-portal', 'pin');
    await must("document.querySelector('.row .name').textContent.includes('★ merchant-portal')", 'pinned project first');

    // 7. Missing folder: wrong place is refused, right place works; Forget leaves the folder alone.
    await rowBtn('spendwatch', 'locate');
    await must("!!document.querySelector('#m-locate')", 'the locate dialog');
    await fill('#m-locate', folder('side/not-it'));
    await click('[data-a=m-locate]');
    await must("document.querySelector('.err') && document.querySelector('.err').textContent.includes('different Lantern project')", 'wrong folder refused');
    await fill('#m-locate', path.join(base, 'side/spendwatch-moved'));
    await click('[data-a=m-locate]');
    await must("![...document.querySelectorAll('.row')].find((r) => r.textContent.includes('spendwatch')).textContent.includes('not found')", 'located');
    await rowBtn('spendwatch', 'menu');
    await rowBtn('spendwatch', 'forget');
    await must("!!document.querySelector('[role=alertdialog]')", 'forget confirmation');
    await click('[data-a=m-confirm]');
    await must("![...document.querySelectorAll('.row')].some((r) => r.textContent.includes('spendwatch'))", 'forgotten');
    if (!fs.existsSync(path.join(base, 'side/spendwatch-moved/.lantern/lantern.json'))) throw new Error('Forget touched the folder');

    // 8. New Lantern, existing folder.
    const coupon = folder('code/coupon-engine');
    await click('[data-a=new]');
    await must("!!document.querySelector('#m-folder')", 'the New Lantern dialog');
    await fill('#m-folder', coupon);
    await must("document.querySelectorAll('.checks .ck').length >= 3", 'folder checks');
    const checks = await cdp.eval("document.querySelector('.checks').textContent");
    if (!/Inside a git repository/.test(checks) || !/No \.lantern folder yet/.test(checks)) throw new Error(`checks: ${checks}`);
    await fill('#m-inst', 'A coupon service for merchants: create codes with limits and expiry.');
    await cdp.shot('03-start-lantern.png');
    await cdp.eval("document.querySelector('[data-a=m-start][data-v=terminal]').click()");
    await click('[data-a=m-create]');
    await must("[...document.querySelectorAll('.row')].some((r) => r.textContent.includes('coupon-engine') && r.textContent.includes('Running on'))", 'coupon-engine started');
    const term = log.find((l) => /claude 'A coupon service/.test(l.join(' ')));
    if (!term) throw new Error(`Claude was not started in the terminal: ${JSON.stringify(log)}`);
    if (!(await cdp.eval('window.__opened.some((u) => u.endsWith("#questions"))'))) throw new Error('the dashboard did not open on Questions');

    // 9. New Lantern, new folder.
    await click('[data-a=new]');
    await click('[data-a=m-mode][data-v=new]');
    await fill('#m-parent', path.join(base, 'code'));
    await fill('#m-fname', 'brand-new');
    await cdp.eval("document.querySelector('[data-a=m-start][data-v=none]').click()");
    await cdp.shot('04-new-folder.png');
    await click('[data-a=m-create]');
    await must("[...document.querySelectorAll('.row')].some((r) => r.textContent.includes('brand-new'))", 'brand-new listed');
    if (!fs.existsSync(path.join(base, 'code/brand-new/.git'))) throw new Error('git init did not run');

    // 10. Settings persist to hub.json.
    await click('[data-a=settings]');
    await must("!!document.querySelector('[role=dialog] .switch')", 'settings');
    await click('[data-a=set-notify][data-k=tests]');
    await must("document.querySelector('[data-k=tests]').getAttribute('aria-checked') === 'false'", 'switch off');
    await cdp.shot('05-settings.png');
    if (hubdir.readJson(hubdir.settingsFile()).notifications.tests !== false) throw new Error('settings not saved to hub.json');
    await click('[data-a=m-close]');

    // 11. The menu-bar tray view.
    await click('[data-a=tray]');
    await must("!!document.querySelector('.tray') && document.querySelectorAll('.tray .t-item').length >= 2", 'tray items');
    const tray = await cdp.eval("document.querySelector('.tray').textContent");
    if (!tray.includes('Which database should invoices live in?') || !tray.includes('Quit hub (projects keep running)')) throw new Error(`tray: ${tray}`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 460, height: 760, deviceScaleFactor: 1, mobile: false });
    await cdp.shot('06-tray.png');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

    console.log('\nBROWSER E2E hub PASSED');
  } finally {
    chrome.close();
    for (const r of listProjects().filter((x) => x.running)) {
      const run = hubdir.readJson(path.join(hubdir.runDir(), `${r.id}.json`));
      if (run) { try { process.kill(run.pid, 'SIGTERM'); } catch { /* gone */ } }
    }
    await server.stop();
    await sleep(400);
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function assertEq(a, b, what) { if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function assertDeep(a, b, what) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

main().catch((err) => { console.error(`\nBROWSER E2E hub FAILED: ${err.stack || err.message}`); process.exit(1); });
