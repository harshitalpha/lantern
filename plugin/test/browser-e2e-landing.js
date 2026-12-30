#!/usr/bin/env node
'use strict';
// Drives the landing page (docs/index.html) in headless Chrome: the install tabs, the interactive
// demo end to end, the feature explorer, FAQ, console errors and missing images. File URL only.
//
//   node test/browser-e2e-landing.js [--out <dir>]

const path = require('node:path');
const { launchChrome, until, sleep } = require('./cdp');

const outArg = process.argv.indexOf('--out');
const OUT = path.resolve(outArg > 0 ? process.argv[outArg + 1] : path.join(__dirname, '..', '..', 'screenshots', 'landing'));
const PAGE = 'file://' + path.join(__dirname, '..', '..', 'docs', 'index.html');

(async () => {
  const chrome = await launchChrome(OUT);
  if (!chrome) { console.log('Chrome not found, skipping'); return; }
  const { cdp, close } = chrome;
  const errors = [];
  cdp.listeners.push((m) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value).join(' '));
  });
  let failed = 0;
  const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failed++; };
  const click = (sel) => cdp.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('missing ${sel}'); e.click(); return true; })()`);
  try {
    await cdp.send('Page.navigate', { url: PAGE });
    await until(() => cdp.eval('document.readyState === "complete"'), 'load');
    await sleep(300);

    // install tabs
    ok((await cdp.eval('document.querySelector("[data-cmd]").textContent')).endsWith('| sh'), 'machine install command is the bare one-liner');
    await click('#install-hero .tab[data-scope="project"]');
    ok((await cdp.eval('document.querySelector("#install-final [data-cmd]").textContent')).includes('--scope project'), 'project tab updates both install boxes');
    await click('#install-hero .tab[data-scope="user"]');

    // demo: question → answer → doc → comment → approve
    await until(() => cdp.eval('!!document.querySelector("#dash .qcard [data-opt]")'), 'question card', 12000);
    ok(true, 'question card appears after Claude’s terminal lines');
    await cdp.eval('document.querySelector("#dash").scrollIntoView({block:"center"})');
    await click('[data-opt="my"]');
    ok(await cdp.eval('document.querySelector("[data-opt=my]").getAttribute("aria-checked")==="true"'), 'picking an option selects it');
    await cdp.shot('01-question.png');
    await click('[data-send]');
    await until(() => cdp.eval('!!document.querySelector("#dash .doc [data-s]")'), 'document card', 12000);
    ok(await cdp.eval('document.querySelector("#term").textContent.includes("answer received: MySQL")'), 'Claude’s terminal shows the chosen answer');
    ok(await cdp.eval('document.querySelector(".sent").textContent.includes("MySQL")'), 'document mentions the chosen answer');
    await click('[data-s="1"]');
    ok(await cdp.eval('!document.querySelector("[data-sendc]").disabled'), 'commenting enables Send to Claude');
    await cdp.shot('02-review.png');
    await click('[data-sendc]');
    await until(() => cdp.eval('!!document.querySelector("[data-approve]")'), 'approve button', 12000);
    ok(await cdp.eval('document.querySelector(".bubble").textContent.includes("Claude:")'), 'Claude replies and republishes v2');
    await click('[data-approve]');
    await until(() => cdp.eval('!document.querySelector("#replay").hidden'), 'replay button', 8000);
    ok(await cdp.eval('document.querySelectorAll("#steps i.on").length===4'), 'all four progress steps lit');
    await click('#replay');
    await until(() => cdp.eval('!!document.querySelector("#dash .qcard [data-opt]")'), 'replayed question', 12000);
    ok(true, 'replay restarts the demo');

    // "Try the live demo" restarts the demo and scrolls to it
    await cdp.eval('window.scrollTo(0, 2000)'); await sleep(300);
    await click('#try-demo');
    await sleep(900);
    ok(await cdp.eval('(() => { const r = document.querySelector("#demo").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()'), 'Try the live demo scrolls the demo into view');
    ok(await cdp.eval('document.querySelector("#demo").classList.contains("pulse")'), 'demo pulses');
    await until(() => cdp.eval('!!document.querySelector("#dash .qcard [data-opt]")'), 'question after Try button', 12000);

    // feature explorer
    const n = await cdp.eval('document.querySelectorAll(".ftab").length');
    ok(n === 8, `explorer has ${n} tabs`);
    for (let i = 0; i < n; i++) {
      await click(`.ftab[data-i="${i}"]`);
      const name = await cdp.eval('document.querySelector("#fpanel h3").textContent');
      if (await cdp.eval('!!document.querySelector("#fpanel img")')) {
        await until(() => cdp.eval('(() => { const i=document.querySelector("#fpanel img"); return i.complete && i.naturalWidth>0; })()'), `${name} image`, 5000);
      }
    }
    ok(true, 'every feature tab renders and its screenshot loads');
    await cdp.eval('document.querySelector("#features").scrollIntoView()');
    await click('.ftab[data-i="3"]');
    await sleep(400);

    // faq + reveal
    await click('details summary');
    ok(await cdp.eval('document.querySelector("details").open'), 'FAQ opens');
    await cdp.eval('window.scrollTo(0, document.body.scrollHeight)'); await sleep(900);
    await cdp.eval('document.querySelectorAll(".reveal").forEach((e) => e.classList.add("in")); window.scrollTo(0,0)'); await sleep(400);
    ok((await cdp.eval('[...document.querySelectorAll("[data-count]")].map((e)=>e.textContent).join(",")')) !== '', 'stat counters present');
    ok(await cdp.eval('document.documentElement.scrollWidth <= innerWidth'), 'no horizontal overflow at 1440px');
    await cdp.shot('03-full.png');

    // mobile
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
    await sleep(300);
    ok(await cdp.eval('document.documentElement.scrollWidth <= innerWidth + 1'), 'no horizontal overflow at 390px');
    const real = errors.filter((e) => e && !/favicon/.test(e));
    ok(real.length === 0, `no console errors${real.length ? ': ' + real.join(' | ') : ''}`);
  } catch (err) { console.log('FAIL', err.message); failed++; }
  close();
  console.log(failed ? `\nLANDING E2E FAILED (${failed})` : '\nLANDING E2E PASSED');
  process.exit(failed ? 1 : 0);
})();
