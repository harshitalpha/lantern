'use strict';
// Drives headless Chrome over the DevTools protocol, with no npm packages.
// Shared by the browser end-to-end scripts.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let v;
    try { v = await fn(); } catch (err) { if (Date.now() > end) throw err; }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

class Cdp {
  constructor(url, outDir) {
    this.outDir = outDir;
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
    if (r.exceptionDetails) throw new Error(`page error: ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text} in ${expr.slice(0, 100)}`);
    return r.result.value;
  }

  async shot(name) {
    const height = await this.eval('Math.max(document.documentElement.scrollHeight, 900)');
    await this.send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor: 1, mobile: false });
    await sleep(150);
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(this.outDir, name);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    await this.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    console.log(`  screenshot ${file}`);
  }
}

// Returns null when no Chrome is installed.
async function launchChrome(outDir) {
  const chrome = CHROME_PATHS.find((p) => fs.existsSync(p));
  if (!chrome) return null;
  fs.mkdirSync(outDir, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-chrome-'));
  const browser = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const [devPort] = (await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n'), 'Chrome to start')).map((x) => x.trim());
  const target = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${devPort}/json/list`).then((x) => x.json()).catch(() => []);
    return r.find((t) => t.type === 'page');
  }, 'a Chrome page');
  const cdp = new Cdp(target.webSocketDebuggerUrl, outDir);
  await cdp.ready;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  return { cdp, close: () => { browser.kill(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

module.exports = { Cdp, launchChrome, until, sleep };
