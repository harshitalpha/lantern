#!/usr/bin/env node
'use strict';
// Browser end-to-end: two fake Claude sessions ask blocking questions; headless
// Chrome opens the real dashboard, answers one question and lets Claude decide
// the other; both sessions must receive their answers. Takes screenshots on the
// way. Drives Chrome over the DevTools protocol, so it needs no npm packages.
//
//   node test/browser-e2e.js [--out <dir>]
// Exits 0 on success; skips (exit 0) if Chrome isn't installed.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ensureSetup } = require('../src/paths');
const { ensureDaemon, call, findDaemon } = require('../src/client');

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const outArg = process.argv.indexOf('--out');
const OUT = path.resolve(outArg > 0 ? process.argv[outArg + 1] : path.join(__dirname, '..', '..', 'screenshots', 'v0'));

async function until(fn, what, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    this.ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      } else if (msg.method) for (const l of this.listeners) l(msg);
    };
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  once(method) {
    return new Promise((resolve) => {
      const l = (msg) => { if (msg.method === method) { this.listeners.splice(this.listeners.indexOf(l), 1); resolve(msg.params); } };
      this.listeners.push(l);
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.text} ${expr.slice(0, 80)}`);
    return r.result.value;
  }

  async shot(name) {
    const height = await this.eval('Math.max(document.documentElement.scrollHeight, 900)');
    await this.send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor: 1, mobile: false });
    await sleep(150);
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    await this.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    console.log(`  screenshot ${file}`);
  }
}

function startFakeClaude(scenario, root, env) {
  const child = spawn(process.execPath, [path.join(__dirname, 'fake-claude.js'), path.join(__dirname, 'scenarios', scenario), '--project', root], {
    env: { ...process.env, ...env },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
  return { child, done, output: () => out };
}

async function main() {
  const chrome = CHROME_PATHS.find((p) => fs.existsSync(p));
  if (!chrome) { console.log('SKIPPED: no Chrome/Chromium found (set CHROME_PATH)'); return; }
  fs.mkdirSync(OUT, { recursive: true });

  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lantern-e2e-'));
  const root = path.join(base, 'invoice-service');
  fs.cpSync(path.join(__dirname, 'fixtures', 'sample-project'), root, { recursive: true });
  const env = { LANTERN_ASK_HOLD_SECONDS: '4', LANTERN_PORT: '' };
  console.log(`project: ${root}`);

  // Session A starts in a clean folder; its blocking question creates .lantern/.
  const a = startFakeClaude('blocking-question.json', root, env);
  await until(() => fs.existsSync(path.join(root, '.lantern', 'daemon.lock')) && findDaemon(root), 'session A to create .lantern/');
  const conn = await ensureDaemon(root);
  await until(async () => (await call(conn, 'GET', '/api/questions?status=open')).questions.length === 1, 'question from A');
  // Session B joins from "another terminal" once Lantern is set up.
  const b = startFakeClaude('auth-question.json', root, env);
  await until(async () => (await call(conn, 'GET', '/api/questions?status=open')).questions.length === 2, 'question from B');
  console.log(`dashboard: ${conn.url}`);

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-chrome-'));
  const browser = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  const cleanup = async () => {
    browser.kill();
    for (const p of [a, b]) if (p.child.exitCode === null) p.child.kill();
    const c = await findDaemon(root);
    if (c) await call(c, 'POST', '/internal/shutdown', {}).catch(() => {});
  };
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    const [devPort] = (await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n'), 'Chrome to start')).map((x) => x.trim());
    const targets = await until(async () => {
      const r = await fetch(`http://127.0.0.1:${devPort}/json/list`).then((x) => x.json()).catch(() => []);
      return r.find((t) => t.type === 'page');
    }, 'a Chrome page');
    const cdp = new Cdp(targets.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: conn.url });
    await loaded;
    await until(() => cdp.eval("document.querySelectorAll('.q').length === 2"), 'both questions on the Overview');
    const title = await cdp.eval('document.title');
    if (!/^\(2\) Lantern/.test(title)) throw new Error(`unexpected title: ${title}`);
    const pill = await cdp.eval("document.querySelector('.pill').textContent");
    if (!/2 Claude sessions/.test(pill)) throw new Error(`top bar should show 2 sessions, got: ${pill}`);
    await cdp.shot('01-overview-two-blocking-questions.png');

    await cdp.eval("document.querySelector('[data-tab=questions]').click()");
    await until(() => cdp.eval("document.querySelectorAll('.group-head').length === 2"), 'questions grouped by session');
    await cdp.shot('02-questions-grouped-by-session.png');

    // Answer A's question on the Overview: pick PostgreSQL, add a note, send.
    await cdp.eval("document.querySelector('[data-tab=overview]').click()");
    await until(() => cdp.eval("!!document.querySelector('[data-action=pick][data-opt=pg]')"), 'the PostgreSQL option');
    await cdp.eval("document.querySelector('[data-action=pick][data-opt=pg]').click()");
    await cdp.eval(`(() => { const el = document.querySelector('[data-bind=note]'); el.focus();
      el.value = 'we already run Postgres for payments'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await cdp.shot('03-answer-picked-with-note.png');
    await cdp.eval("document.querySelector('[data-action=send]').click()");
    await until(() => cdp.eval("!!document.querySelector('.sent')"), 'the "sent" confirmation');
    await until(() => cdp.eval("document.querySelectorAll('.q').length === 1"), 'A\'s card to leave');
    await cdp.shot('04-answer-sent.png');

    const ra = await Promise.race([a.done, sleep(15000).then(() => ({ code: 'timeout', out: a.output() }))]);
    if (ra.code !== 0) throw new Error(`session A did not get its answer:\n${ra.out}`);
    console.log('  session A received: PostgreSQL + note, scenario PASSED');

    // B: let Claude decide, from the Questions screen.
    await cdp.eval("document.querySelector('[data-tab=questions]').click()");
    await until(() => cdp.eval("!!document.querySelector('[data-action=decide]')"), 'B\'s Let Claude decide button');
    await cdp.eval("document.querySelector('[data-action=decide]').click()");
    await until(() => cdp.eval("document.querySelectorAll('.q').length === 0"), 'no open questions left');
    const rb = await Promise.race([b.done, sleep(15000).then(() => ({ code: 'timeout', out: b.output() }))]);
    if (rb.code !== 0) throw new Error(`session B did not get its answer:\n${rb.out}`);
    console.log('  session B received: decided_by claude, scenario PASSED');
    await until(() => cdp.eval("document.title.startsWith('Lantern')"), 'title without a count');
    await until(() => cdp.eval("document.querySelectorAll('.a-row').length === 2"), 'both answers listed');
    await cdp.shot('05-questions-all-answered.png');

    await cdp.eval("document.querySelector('[data-tab=overview]').click()");
    await sleep(300);
    await cdp.shot('06-overview-after.png');
    console.log('\nBROWSER E2E PASSED');
  } finally {
    await cleanup();
  }
}

main().catch((err) => { console.error(`\nBROWSER E2E FAILED: ${err.stack || err.message}`); process.exit(1); });
