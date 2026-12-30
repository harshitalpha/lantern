'use strict';
// Reads the output of a test command into one record per test:
// {name, file, status: pass|fail|skip, duration_ms, error}. Supports
// `go test` (-json, or -v text), pytest (-v / -rA / -rf), and jest (--json, or verbose text).
// Machines report results; Claude only adds what a machine can't (describe_tests).

const COMMAND = /(^|[\s;&|(])(go\s+test|pytest|py\.test|python3?\s+-m\s+pytest|jest|vitest|npx\s+(jest|vitest)|(npm|yarn|pnpm)\s+(run\s+)?test)\b/;

const isTestCommand = (cmd) => typeof cmd === 'string' && COMMAND.test(cmd);
const clip = (s, n = 4000) => (s.length > n ? s.slice(0, n) + '\n…' : s);
const ms = (sec) => Math.round(Number(sec) * 1000) || 0;

function parseGoJson(text) {
  const lines = text.split('\n').filter((l) => l.startsWith('{'));
  if (!lines.length) return null;
  const out = new Map();
  const output = new Map();
  let any = false;
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || !e.Action) continue;
    any = true;
    const key = e.Test ? `${e.Package}::${e.Test}` : null;
    if (!key) continue;
    if (e.Action === 'output') output.set(key, (output.get(key) || '') + e.Output);
    else if (['pass', 'fail', 'skip'].includes(e.Action)) {
      out.set(key, { name: e.Test, file: e.Package, status: e.Action, duration_ms: ms(e.Elapsed), error: null });
    }
  }
  if (!any) return null;
  for (const [key, r] of out) if (r.status === 'fail') r.error = clip((output.get(key) || '').split('\n').filter((l) => !/^(=== |--- |\s*$)/.test(l)).join('\n').trim()) || 'failed';
  // A parent test fails when a subtest does; keep only the leaves' blame.
  return [...out.values()];
}

function parseGoText(text) {
  const runs = [];
  const output = new Map();
  let pkg = null;
  let current = null; // the test whose output we are reading
  for (const line of text.split('\n')) {
    const run = line.match(/^=== (?:RUN|CONT|NAME)\s+(\S+)/);
    if (run) { current = run[1]; continue; }
    const t = line.match(/^\s*--- (PASS|FAIL|SKIP): (\S+) \(([\d.]+)s\)/);
    if (t) {
      runs.push({ name: t[2], file: null, status: t[1].toLowerCase(), duration_ms: ms(t[3]), error: null });
      current = t[2]; // non-verbose runs print the output after this line
      continue;
    }
    const p = line.match(/^(ok|FAIL|\?)\s+(\S+)/);
    if (p) { pkg = p[2]; for (const r of runs) if (r.file === null) r.file = pkg; current = null; continue; }
    if (current && line.trim() && !/^(PASS|FAIL)$/.test(line.trim())) output.set(current, (output.get(current) || '') + line.trim() + '\n');
  }
  for (const r of runs) {
    if (r.file === null) r.file = pkg;
    if (r.status === 'fail') r.error = clip((output.get(r.name) || 'failed').trim());
  }
  return runs.length ? runs : null;
}

function parsePytest(text) {
  const runs = [];
  const re = /^(\S+?\.py)::(\S+)\s+(PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)\b/;
  for (const line of text.split('\n')) {
    const m = line.match(re);
    if (m) runs.push({ name: m[2], file: m[1], status: { PASSED: 'pass', XPASS: 'pass', FAILED: 'fail', ERROR: 'fail' }[m[3]] || 'skip', duration_ms: 0, error: null });
  }
  if (!runs.length) {
    // Without -v: failures only, from the short summary (-rf).
    for (const m of text.matchAll(/^FAILED (\S+?\.py)::(\S+)(?: - (.*))?$/gm)) runs.push({ name: m[2], file: m[1], status: 'fail', duration_ms: 0, error: m[3] || 'failed' });
  }
  if (!runs.length) return null;
  const blocks = text.split(/^_{3,} (.+?) _{3,}$/m);
  for (let i = 1; i < blocks.length; i += 2) {
    const name = blocks[i].trim();
    const body = blocks[i + 1].split(/^={3,}/m)[0].trim();
    for (const r of runs) if (r.status === 'fail' && (r.name === name || r.name.endsWith('::' + name))) r.error = clip(body);
  }
  for (const r of runs) if (r.status === 'fail' && !r.error) r.error = 'failed';
  const dur = [...text.matchAll(/^([\d.]+)s (?:call|setup|teardown)\s+(\S+?\.py)::(\S+)/gm)];
  for (const d of dur) for (const r of runs) if (r.file === d[2] && r.name === d[3]) r.duration_ms += ms(d[1]);
  return runs;
}

function parseJestJson(text) {
  const start = text.indexOf('{"numTotalTestSuites"');
  let doc = null;
  try { doc = JSON.parse(start >= 0 ? text.slice(start) : text.trim()); } catch { /* not json */ }
  if (!doc || !Array.isArray(doc.testResults)) return null;
  const runs = [];
  for (const f of doc.testResults) {
    for (const a of f.assertionResults || []) {
      runs.push({
        name: a.fullName || a.title, file: f.name, duration_ms: Math.round(a.duration || 0),
        status: a.status === 'passed' ? 'pass' : a.status === 'failed' ? 'fail' : 'skip',
        error: a.status === 'failed' ? clip((a.failureMessages || []).join('\n').replace(/\u001b\[[0-9;]*m/g, '')) : null,
      });
    }
  }
  return runs.length ? runs : null;
}

function parseJestText(text) {
  const runs = [];
  let file = null;
  for (const line of text.replace(/\u001b\[[0-9;]*m/g, '').split('\n')) {
    const f = line.match(/^\s*(PASS|FAIL)\s+(\S+)/);
    if (f) { file = f[2]; continue; }
    const t = line.match(/^\s+([✓✕○])\s+(.+?)(?: \((\d+) ms\))?$/);
    if (t) runs.push({ name: t[2], file, status: { '✓': 'pass', '✕': 'fail', '○': 'skip' }[t[1]], duration_ms: Number(t[3]) || 0, error: t[1] === '✕' ? 'failed (see the jest output)' : null });
  }
  return runs.length ? runs : null;
}

function parseTestOutput(command, text) {
  if (typeof text !== 'string' || !text.trim() || !isTestCommand(command)) return [];
  const tries = /go\s+test/.test(command) ? [parseGoJson, parseGoText]
    : /pytest|py\.test/.test(command) ? [parsePytest]
      : [parseJestJson, parseJestText, parsePytest, parseGoJson, parseGoText];
  for (const fn of tries) {
    const r = fn(text);
    if (r && r.length) return r;
  }
  return [];
}

module.exports = { isTestCommand, parseTestOutput, parseGoJson, parseGoText, parsePytest, parseJestJson, parseJestText };
