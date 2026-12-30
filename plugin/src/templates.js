'use strict';
// Built-in templates: each is a folder (schema.json, guidance.md) shipped with
// the plugin; a project overrides or adds one in .lantern/templates/<kind>/.
// The renderer turns validated data into the markdown written to docs/.

const fs = require('node:fs');
const path = require('node:path');
const { validate } = require('./jsonschema');

const BUILTIN = path.join(__dirname, '..', 'templates');
const DESCRIPTIONS = {
  prd: 'Product requirements: problem, users, goals, non-goals, success metrics, scope, open questions.',
  design_doc: 'High-level design: context, architecture, components, data flow, failure modes, alternatives.',
  lld: 'Low-level design: packages and interfaces, key algorithms, transaction boundaries, error handling.',
  api_spec: 'API spec: per API name, method, path, input and output JSON, errors and a sequence diagram.',
  adr: 'Architecture decision record: context, decision, alternatives, consequences, status.',
  data_schema: 'Data schema: entities with fields, keys and indexes, plus relations (drawn as an ER diagram).',
};
const DEFAULT_CATEGORY = { prd: 'product', design_doc: 'engineering', lld: 'engineering', api_spec: 'engineering', adr: 'engineering', data_schema: 'data' };

const list = (items) => items.map((x) => `- ${x}`).join('\n');
const json = (v) => '```json\n' + JSON.stringify(v, null, 2) + '\n```';
const table = (head, rows) => `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map((r) => `| ${r.map((c) => String(c ?? '').replace(/\|/g, '\\|')).join(' | ')} |`).join('\n')}`;

const RENDER = {
  prd: (t, d) => [`# ${t}`, '## Problem', d.problem, '## Users', list(d.users), '## Goals', list(d.goals), '## Non-goals', d.non_goals.length ? list(d.non_goals) : 'None stated.',
    '## Success metrics', list(d.success_metrics), '## Scope', d.scope, '## Open questions', d.open_questions.length ? list(d.open_questions) : 'None open.'].join('\n\n'),
  design_doc: (t, d) => [`# ${t}`, '## Context', d.context, '## Architecture', d.architecture, '## Components', table(['Component', 'Responsibility'], d.components.map((c) => [c.name, c.responsibility])),
    '## Data flow', d.data_flow, '## Failure modes', d.failure_modes.length ? table(['Failure', 'Handling'], d.failure_modes.map((f) => [f.failure, f.handling])) : 'None listed.',
    '## Alternatives', d.alternatives.length ? table(['Option', 'Why not'], d.alternatives.map((a) => [a.option, a.why_not])) : 'None considered.'].join('\n\n'),
  lld: (t, d) => [`# ${t}`, '## Packages and interfaces', ...d.packages.flatMap((p) => [`### ${p.name}`, p.responsibility, p.interfaces.length ? list(p.interfaces.map((i) => `\`${i}\``)) : '']),
    '## Key algorithms', ...d.algorithms.flatMap((a) => [`### ${a.name}`, a.description]), '## Transaction boundaries', d.transaction_boundaries.length ? list(d.transaction_boundaries) : 'None.',
    '## Error handling', d.error_handling].filter((x) => x !== '').join('\n\n'),
  api_spec: (t, d) => [`# ${t}`, ...d.groups.flatMap((g) => [`## ${g.name}`, ...g.apis.flatMap((a) => [
    `### ${a.name}`, `\`${a.method} ${a.path}\``, '**Input**', json(a.input), '**Output**', json(a.output),
    '**Errors**', a.errors.length ? list(a.errors.map((e) => `${e.status}: ${e.when}`)) : 'None.',
    '**Sequence**', a.sequence.steps.map((s, i) => `${i + 1}. ${a.sequence.participants[s.from]} → ${a.sequence.participants[s.to]} (${s.kind}): ${s.label}`).join('\n')])])].join('\n\n'),
  adr: (t, d) => [`# ${t}`, `**Status:** ${d.status}`, '## Context', d.context, '## Decision', d.decision, '## Alternatives considered',
    d.alternatives.length ? table(['Option', 'Why not'], d.alternatives.map((a) => [a.option, a.why_not])) : 'None recorded.', '## Consequences', d.consequences].join('\n\n'),
  data_schema: (t, d) => [`# ${t}`, '## Entities', ...d.entities.flatMap((e) => [`### ${e.name}`, table(['Field', 'Type', 'Key', 'Index'], e.fields.map((f) => [f.name, f.type, f.key || '', f.index || '']))]),
    '## Relations', d.relations.length ? list(d.relations.map((r) => `${r.from} ${{ one_to_one: '1—1', one_to_many: '1—N', many_to_many: 'N—N' }[r.kind] || '—'} ${r.to}`)) : 'None.'].join('\n\n'),
};

class Templates {
  constructor(projectTemplatesDir) {
    this.projectDir = projectTemplatesDir;
  }

  read(kind, file) {
    for (const dir of [this.projectDir, BUILTIN]) {
      if (!dir) continue;
      try { return fs.readFileSync(path.join(dir, kind, file), 'utf8'); } catch { /* try next */ }
    }
    return null;
  }

  kinds() {
    const found = new Set(Object.keys(RENDER));
    try { for (const d of fs.readdirSync(this.projectDir)) if (RENDER[d] || fs.existsSync(path.join(this.projectDir, d, 'schema.json'))) found.add(d); } catch { /* none */ }
    return [...found];
  }

  has(kind) { return !!RENDER[kind] && !!this.read(kind, 'schema.json'); }

  schema(kind) {
    const raw = this.read(kind, 'schema.json');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  describe(kind) {
    return {
      kind,
      description: DESCRIPTIONS[kind] || `Custom template ${kind}.`,
      default_category: DEFAULT_CATEGORY[kind] || null,
      schema: this.schema(kind),
      guidance: (this.read(kind, 'guidance.md') || '').trim(),
      example: EXAMPLES[kind] || null,
    };
  }

  // Returns {errors, body}. Extra checks cover what a schema can't say.
  render(kind, title, data) {
    const schema = this.schema(kind);
    if (!schema) return { errors: [`template ${kind} has no readable schema.json`] };
    const errors = validate(data, schema);
    if (!errors.length) errors.push(...extra(kind, data));
    if (errors.length) return { errors };
    try {
      return { errors: [], body: RENDER[kind](title, normalize(kind, data)) };
    } catch {
      // A project schema that differs from the built-in one: render its fields generically.
      return { errors: [], body: generic(title, data) };
    }
  }
}

// Optional lists the schema allows to be missing.
// Headings per field: text as paragraphs, lists as bullets, anything else as JSON.
function generic(title, data) {
  const out = [`# ${title}`];
  for (const [k, v] of Object.entries(data)) {
    out.push(`## ${k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())}`);
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out.push(list(v));
    else out.push(json(v));
  }
  return out.join('\n\n');
}

function normalize(kind, d) {
  const c = JSON.parse(JSON.stringify(d));
  if (kind === 'api_spec') for (const g of c.groups) for (const a of g.apis) { a.errors = a.errors || []; a.input = a.input || {}; a.output = a.output || {}; }
  if (kind === 'data_schema') c.relations = c.relations || [];
  if (kind === 'prd') { c.non_goals = c.non_goals || []; c.open_questions = c.open_questions || []; }
  if (kind === 'design_doc') { c.failure_modes = c.failure_modes || []; c.alternatives = c.alternatives || []; }
  if (kind === 'lld') { c.algorithms = c.algorithms || []; c.transaction_boundaries = c.transaction_boundaries || []; }
  if (kind === 'adr') c.alternatives = c.alternatives || [];
  return c;
}

function extra(kind, d) {
  const errors = [];
  if (kind === 'api_spec') {
    const seen = new Set();
    d.groups.forEach((g, gi) => g.apis.forEach((a, ai) => {
      const at = `data.groups[${gi}].apis[${ai}]`;
      if (seen.has(a.name)) errors.push(`${at}.name: "${a.name}" is used twice; API names must be unique`);
      seen.add(a.name);
      if (/[\/#?]/.test(a.name)) errors.push(`${at}.name: "${a.name}" must not contain / # or ?`);
      const n = a.sequence.participants.length;
      a.sequence.steps.forEach((s, si) => {
        if (s.from >= n || s.to >= n) errors.push(`${at}.sequence.steps[${si}]: from/to must be indexes into participants (0 to ${n - 1})`);
      });
    }));
  }
  if (kind === 'data_schema') {
    const names = new Set(d.entities.map((e) => e.name));
    (d.relations || []).forEach((r, i) => {
      for (const side of ['from', 'to']) if (!names.has(r[side])) errors.push(`data.relations[${i}].${side}: "${r[side]}" is not one of the entities`);
    });
  }
  return errors;
}

const EXAMPLES = {
  api_spec: { groups: [{ name: 'Invoice ops', apis: [{ name: 'SendInvoice', method: 'POST', path: '/v1/invoices/{id}/send', input: {}, output: { status: 'SENT' },
    errors: [{ status: 409, when: 'invoice is PAID' }],
    sequence: { participants: ['Merchant app', 'Invoice API', 'Postgres'], steps: [{ from: 0, to: 1, label: 'POST /v1/invoices/{id}/send', kind: 'call' }, { from: 1, to: 2, label: 'status = SENT', kind: 'call' }, { from: 2, to: 1, label: 'ok', kind: 'return' }] } }] }] },
  adr: { context: 'Invoices need unique numbers per merchant.', decision: 'Use PostgreSQL.', alternatives: [{ option: 'MySQL', why_not: 'Team has no operational experience' }], consequences: 'We run and back up Postgres.', status: 'accepted' },
};

module.exports = { Templates, RENDER, DEFAULT_CATEGORY };
