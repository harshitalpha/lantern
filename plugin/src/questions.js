'use strict';
// ask_user rules: what Claude may ask, what the browser may answer, and what
// Claude gets back. Shared by the daemon, the MCP server and the tests.

const KINDS = ['single_choice', 'multi_choice', 'yes_no', 'free_text'];
const ON_TIMEOUT = ['use_recommended', 'keep_waiting', 'skip'];
const MAX_PER_CALL = 4;

class ValidationError extends Error {
  constructor(errors) {
    super(errors.join('; '));
    this.errors = errors;
    this.status = 400;
  }
}

const isStr = (v) => typeof v === 'string' && v.trim() !== '';

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'option';
}

function normalizeOptions(raw, where, errors) {
  if (!Array.isArray(raw)) {
    errors.push(`${where}.options must be a list of {id, label, detail}`);
    return [];
  }
  const out = [];
  const seen = new Set();
  raw.forEach((o, i) => {
    let opt;
    if (typeof o === 'string') opt = { id: slug(o), label: o };
    else if (o && typeof o === 'object') {
      const label = isStr(o.label) ? o.label.trim() : isStr(o.id) ? String(o.id) : '';
      opt = { id: isStr(o.id) ? String(o.id).trim() : slug(label), label };
      if (isStr(o.detail)) opt.detail = o.detail.trim();
    }
    if (!opt || !opt.label) { errors.push(`${where}.options[${i}] needs a label`); return; }
    if (seen.has(opt.id)) { errors.push(`${where}.options[${i}] repeats id "${opt.id}"`); return; }
    seen.add(opt.id);
    out.push(opt);
  });
  return out;
}

function normalizeOne(q, where, errors) {
  if (!q || typeof q !== 'object') { errors.push(`${where} must be an object`); return null; }
  let kind = q.kind;
  if (kind === undefined) kind = q.options ? 'single_choice' : 'free_text';
  if (!KINDS.includes(kind)) errors.push(`${where}.kind must be one of ${KINDS.join(', ')}`);
  if (!isStr(q.title)) errors.push(`${where}.title is required: one line, phrased as a question`);
  else if (q.title.length > 300) errors.push(`${where}.title is longer than 300 characters; move detail into body`);

  let options = [];
  if (kind === 'single_choice' || kind === 'multi_choice') {
    options = normalizeOptions(q.options, where, errors);
    if (options.length < 2) errors.push(`${where}.options needs at least 2 choices`);
    if (options.length > 8) errors.push(`${where}.options has more than 8 choices`);
  } else if (kind === 'yes_no') {
    options = q.options ? normalizeOptions(q.options, where, errors) : [];
    if (options.length !== 2) options = [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }];
  }

  let recommended = q.recommended === undefined || q.recommended === '' ? null : q.recommended;
  const ids = options.map((o) => o.id);
  if (kind === 'yes_no' && typeof recommended === 'boolean') recommended = recommended ? ids[0] : ids[1];
  if (kind === 'single_choice' || kind === 'yes_no') {
    if (recommended === null) errors.push(`${where}.recommended is required: name the option you would pick`);
    else if (!ids.includes(String(recommended))) {
      // Accept a label as well as an id.
      const byLabel = options.find((o) => o.label.toLowerCase() === String(recommended).toLowerCase());
      if (byLabel) recommended = byLabel.id;
      else errors.push(`${where}.recommended "${recommended}" is not one of the option ids: ${ids.join(', ')}`);
    } else recommended = String(recommended);
  } else if (kind === 'multi_choice') {
    const list = recommended === null ? [] : Array.isArray(recommended) ? recommended.map(String) : [String(recommended)];
    if (!list.length) errors.push(`${where}.recommended is required: the option ids you would pick`);
    const bad = list.filter((id) => !ids.includes(id));
    if (bad.length) errors.push(`${where}.recommended has unknown option ids: ${bad.join(', ')}`);
    recommended = list;
  } else if (kind === 'free_text') {
    recommended = recommended === null ? null : String(recommended);
  }

  if (q.blocking === false && recommended === null) errors.push(`${where}.recommended is required for a non-blocking question: it is the default you go ahead with`);
  let timeout = null;
  if (q.timeout_seconds !== undefined && q.timeout_seconds !== null) {
    timeout = Number(q.timeout_seconds);
    if (!Number.isInteger(timeout) || timeout < 30) {
      errors.push(`${where}.timeout_seconds must be a whole number of seconds, at least 30`);
      timeout = null;
    }
  }
  let onTimeout = q.on_timeout || (timeout ? 'use_recommended' : 'keep_waiting');
  if (!ON_TIMEOUT.includes(onTimeout)) {
    errors.push(`${where}.on_timeout must be one of ${ON_TIMEOUT.join(', ')}`);
    onTimeout = 'keep_waiting';
  }
  if (onTimeout === 'use_recommended' && kind === 'free_text' && recommended === null && timeout) {
    errors.push(`${where}: on_timeout use_recommended needs a recommended answer`);
  }
  if (onTimeout === 'keep_waiting') timeout = null;

  let context = null;
  if (q.context && typeof q.context === 'object') {
    context = {};
    if (isStr(q.context.artifact_path)) context.artifact_path = q.context.artifact_path.trim();
    if (isStr(q.context.section)) context.section = q.context.section.trim();
    if (isStr(q.context.activity)) context.activity = q.context.activity.trim();
    if (!Object.keys(context).length) context = null;
  }

  return {
    kind,
    title: isStr(q.title) ? q.title.trim() : '',
    body: isStr(q.body) ? q.body.trim() : null,
    options,
    recommended,
    blocking: q.blocking !== false,
    context,
    timeout_seconds: timeout,
    on_timeout: onTimeout,
  };
}

// ask_user takes either one question (fields at the top level) or
// {questions: [...]} with up to 4 related questions.
function normalizeAsk(args) {
  const errors = [];
  const list = args && Array.isArray(args.questions) ? args.questions : [args];
  if (!list.length) errors.push('questions is empty');
  if (list.length > MAX_PER_CALL) errors.push(`at most ${MAX_PER_CALL} questions per call`);
  const questions = list.slice(0, MAX_PER_CALL).map((q, i) => normalizeOne(q, list.length > 1 ? `questions[${i}]` : 'question', errors));
  if (errors.length) throw new ValidationError(errors);
  return questions;
}

// Validates an answer from the dashboard.
function normalizeAnswer(question, body) {
  const b = body || {};
  const note = isStr(b.note) ? b.note.trim().slice(0, 2000) : null;
  const ids = question.options.map((o) => o.id);
  if (b.keep && !question.blocking) return { answer: question.recommended ?? null, decided_by: 'user', note };
  if (b.let_claude_decide) {
    return { answer: question.recommended ?? null, decided_by: 'claude', note };
  }
  let answer = b.answer;
  const errors = [];
  switch (question.kind) {
    case 'single_choice':
      if (!ids.includes(String(answer))) errors.push(`answer must be one of: ${ids.join(', ')}`);
      answer = String(answer);
      break;
    case 'yes_no':
      if (typeof answer === 'boolean') answer = answer ? ids[0] : ids[1];
      if (!ids.includes(String(answer))) errors.push(`answer must be one of: ${ids.join(', ')}`);
      answer = String(answer);
      break;
    case 'multi_choice': {
      const list = Array.isArray(answer) ? answer.map(String) : answer === undefined || answer === null ? [] : [String(answer)];
      if (!list.length) errors.push('pick at least one option');
      const bad = list.filter((id) => !ids.includes(id));
      if (bad.length) errors.push(`unknown options: ${bad.join(', ')}`);
      answer = ids.filter((id) => list.includes(id));
      break;
    }
    case 'free_text':
      if (!isStr(answer)) errors.push('answer is empty');
      else answer = answer.trim().slice(0, 10000);
      break;
    default:
      errors.push('unknown question kind');
  }
  if (errors.length) throw new ValidationError(errors);
  return { answer, decided_by: 'user', note };
}

function labelOf(question, answer) {
  if (answer === null || answer === undefined) return null;
  if (question.kind === 'free_text') return null;
  const byId = new Map(question.options.map((o) => [o.id, o.label]));
  if (Array.isArray(answer)) return answer.map((id) => byId.get(id) || id);
  return byId.get(answer) || String(answer);
}

// What Claude receives for one question.
function resultForClaude(q) {
  const out = { question_id: q.id, title: q.title, status: q.status };
  if (q.status === 'open') return out;
  out.answer = q.answer;
  const label = labelOf(q, q.answer);
  if (label !== null) out.answer_label = label;
  if (q.note) out.note = q.note;
  out.decided_by = q.decided_by;
  if (q.status === 'timed_out') {
    out.timeout_action = q.on_timeout;
    if (q.on_timeout === 'skip') out.answer = null;
  }
  return out;
}

module.exports = { KINDS, ON_TIMEOUT, MAX_PER_CALL, ValidationError, normalizeAsk, normalizeAnswer, resultForClaude, labelOf };
