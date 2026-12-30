'use strict';
// publish_artifact rules and version diffs. Shared by the daemon, the MCP
// server (which validates before it creates anything) and the tests.

const path = require('node:path');
const { sections } = require('./markdown');
const { ValidationError } = require('./questions');

const KINDS = ['prd', 'design_doc', 'lld', 'api_spec', 'adr', 'data_schema', 'free'];
const DEFAULT_CATEGORY = { prd: 'product', data_schema: 'data' };
const BODY_FORMATS = ['markdown', 'html'];
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SUMMARY = 220;

const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const ABBREV = /\b(e\.g|i\.e|etc|vs|approx|incl|cf)\./gi;

function stringList(v, where, errors, max) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    errors.push(`${where} must be a list of strings`);
    return [];
  }
  const out = v.map((x) => x.trim()).filter(Boolean);
  if (max && out.length > max) errors.push(`${where} has ${out.length} lines; keep it to ${max} at most`);
  return out;
}

function extFor(format) {
  return format === 'html' ? '.html' : '.md';
}

// Returns the normalised publish, or throws ValidationError listing everything wrong.
function normalizePublish(args, { categories = [], templates = null, templatesOn = true } = {}) {
  const errors = [];
  const a = args && typeof args === 'object' ? args : {};

  // path: a file under docs/, inside the project.
  let relPath = null;
  if (!isStr(a.path)) errors.push('path is required, e.g. "docs/api-spec.md"');
  else {
    const p = path.posix.normalize(a.path.trim().replace(/\\/g, '/'));
    if (path.posix.isAbsolute(p) || p.startsWith('../') || p === '..') errors.push('path must be relative to the project folder');
    else if (!p.startsWith('docs/')) errors.push('path must be under docs/, e.g. "docs/api-spec.md"');
    else if (!/\.(md|markdown|html?)$/i.test(p)) errors.push('path must end in .md or .html');
    else relPath = p;
  }

  if (!KINDS.includes(a.kind)) errors.push(`kind must be one of ${KINDS.join(', ')}; name what the document is, Lantern never guesses`);
  if (!isStr(a.title)) errors.push('title is required');
  else if (a.title.length > 160) errors.push('title is longer than 160 characters');

  let category = a.category === undefined || a.category === null || a.category === '' ? null : String(a.category);
  const ids = categories.map((c) => c.id);
  if (category !== null && ids.length && !ids.includes(category)) errors.push(`category "${category}" is not defined; use one of ${ids.join(', ')}`);
  if (category === null && KINDS.includes(a.kind)) {
    category = DEFAULT_CATEGORY[a.kind] || (a.kind === 'free' ? null : 'engineering');
    if (a.kind === 'free') errors.push(`category is required for kind "free": one of ${ids.join(', ')}`);
  }

  // header: required on every artifact.
  const h = a.header && typeof a.header === 'object' ? a.header : null;
  const header = { summary: '', needs_input: [], changes: [] };
  if (!h) errors.push('header is required: {summary, needs_input, changes}');
  else {
    if (!isStr(h.summary)) errors.push('header.summary is required: one sentence a busy engineer can stop at');
    else {
      const sum = h.summary.trim();
      const sentences = sum.replace(ABBREV, (m) => m.slice(0, -1)).split(/[.!?]+\s+(?=[A-Z0-9"“])/);
      if (/\n/.test(sum) || sentences.length > 1) errors.push('header.summary must be one sentence');
      else if (sum.length > MAX_SUMMARY) errors.push(`header.summary is ${sum.length} characters; keep it under ${MAX_SUMMARY}`);
      header.summary = sum;
    }
    header.needs_input = stringList(h.needs_input, 'header.needs_input', errors);
    header.changes = stringList(h.changes, 'header.changes', errors, 5);
  }

  // reading guide: required, so the user knows what is safe to skip.
  const guide = { must_read: [], skim: [], skip: [] };
  const g = a.reading_guide && typeof a.reading_guide === 'object' ? a.reading_guide : null;
  if (!g) errors.push('reading_guide is required: {must_read, skim, skip}, honest about what is safe to skip');
  else {
    for (const k of Object.keys(guide)) guide[k] = stringList(g[k], `reading_guide.${k}`, errors);
    if (!guide.must_read.length && !guide.skim.length && !guide.skip.length) {
      errors.push('reading_guide needs at least one entry in must_read, skim or skip');
    }
  }

  // body: a template's structured data (rendered here), or free-form markdown/html.
  const hasTemplate = !!(templates && templatesOn && KINDS.includes(a.kind) && a.kind !== 'free' && templates.has(a.kind));
  const bodyErrorsFrom = errors.length;
  const wantsTemplate = a.template !== undefined && a.template !== null && a.template !== '';
  let body = a.body;
  let format = a.body_format;
  let data = null;
  let template = null;
  if (wantsTemplate) {
    if (!templates || !templates.has(String(a.template))) errors.push(`template "${a.template}" does not exist; call list_templates to see them`);
    else if (a.template !== a.kind) errors.push(`template "${a.template}" does not match kind "${a.kind}"; a ${a.kind} uses template "${a.kind}"`);
    else if (a.data === undefined || a.data === null) errors.push('data is required with a template: send the structured content, not body');
    else {
      if (typeof a.body === 'string' && a.body.trim()) errors.push('send either template + data or body, not both');
      const r = templates.render(a.kind, isStr(a.title) ? a.title.trim() : 'Untitled', a.data);
      if (r.errors.length) errors.push(...r.errors.map((e) => `${e} (template ${a.kind}; see list_templates)`));
      else { body = r.body; data = a.data; template = a.kind; format = 'markdown'; }
    }
  } else {
    if (a.data !== undefined && a.data !== null) errors.push('data is only used with a template; name the template or send body');
    if (hasTemplate) errors.push(`kind "${a.kind}" has a template: send template: "${a.kind}" and data matching its schema (list_templates shows it), or use kind "free" for a document that isn't one`);
  }
  if (format === undefined || format === null) format = relPath && /\.html?$/i.test(relPath) ? 'html' : 'markdown';
  if (!BODY_FORMATS.includes(format)) errors.push(`body_format must be one of ${BODY_FORMATS.join(', ')}`);
  else if (relPath && (format === 'html') !== /\.html?$/i.test(relPath)) {
    errors.push(`body_format ${format} does not match the file extension of ${relPath}`);
  }
  if (typeof body !== 'string' || !body.trim()) { if (errors.length === bodyErrorsFrom) errors.push('body is required: the full content of the document'); }
  else if (Buffer.byteLength(body) > MAX_BODY_BYTES) errors.push('body is larger than 2 MB');

  if (errors.length) throw new ValidationError(errors);
  return {
    path: relPath,
    kind: a.kind,
    category,
    title: a.title.trim(),
    header,
    reading_guide: guide,
    body,
    body_format: format,
    template,
    data,
  };
}

// ---- diffs -------------------------------------------------------------------

// Line diff by longest common subsequence; sections are small, so O(n*m) is fine.
function lineDiff(a, b) {
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return [...a.map((s) => ({ t: '-', s })), ...b.map((s) => ({ t: '+', s }))];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ t: ' ', s: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: '-', s: a[i++] });
    else out.push({ t: '+', s: b[j++] });
  }
  while (i < n) out.push({ t: '-', s: a[i++] });
  while (j < m) out.push({ t: '+', s: b[j++] });
  return out;
}

// Keeps changed lines with two lines of context either side.
function trimContext(lines, ctx = 2) {
  const keep = new Array(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.t === ' ') return;
    for (let k = Math.max(0, i - ctx); k <= Math.min(lines.length - 1, i + ctx); k++) keep[k] = true;
  });
  const out = [];
  let skipped = false;
  lines.forEach((l, i) => {
    if (keep[i]) { out.push(l); skipped = false; } else if (!skipped) { out.push({ t: '…', s: '' }); skipped = true; }
  });
  return out;
}

// Section-level diff between two bodies. HTML is compared as one section.
function diffBodies(oldBody, newBody, format = 'markdown') {
  const split = (body) => (format === 'html'
    ? [{ heading: 'Page', lines: String(body).split('\n') }]
    : sections(body));
  const A = split(oldBody);
  const B = split(newBody);
  const used = new Set();
  const out = [];
  for (const sb of B) {
    const idx = A.findIndex((sa, i) => !used.has(i) && sa.heading === sb.heading);
    if (idx < 0) {
      out.push({ heading: sb.heading || 'Introduction', status: 'added', lines: sb.lines.filter((l) => l.trim()).map((s) => ({ t: '+', s })) });
      continue;
    }
    used.add(idx);
    const sa = A[idx];
    if (sa.lines.join('\n') === sb.lines.join('\n')) { out.push({ heading: sb.heading || 'Introduction', status: 'same', lines: [] }); continue; }
    out.push({ heading: sb.heading || 'Introduction', status: 'changed', lines: trimContext(lineDiff(sa.lines, sb.lines)) });
  }
  A.forEach((sa, i) => {
    if (!used.has(i)) out.push({ heading: sa.heading || 'Introduction', status: 'removed', lines: sa.lines.filter((l) => l.trim()).map((s) => ({ t: '-', s })) });
  });
  const count = (st) => out.filter((s) => s.status === st).length;
  return { sections: out, summary: { added: count('added'), removed: count('removed'), changed: count('changed'), same: count('same') } };
}

// One line per touched section, for headers and rollback messages.
function describeDiff(diff, max = 12) {
  const lines = diff.sections.filter((s) => s.status !== 'same').map((s) => {
    const adds = s.lines.filter((l) => l.t === '+').length;
    const dels = s.lines.filter((l) => l.t === '-').length;
    const verb = s.status === 'added' ? 'added' : s.status === 'removed' ? 'removed' : 'changed';
    return `${verb} section "${s.heading}" (+${adds} −${dels} lines)`;
  });
  return lines.length > max ? lines.slice(0, max).concat(`…and ${lines.length - max} more`) : lines;
}

module.exports = { KINDS, BODY_FORMATS, normalizePublish, extFor, diffBodies, describeDiff, lineDiff };
