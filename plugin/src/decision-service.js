'use strict';
// Decisions (ADRs): record_decision, the provisional decisions Lantern writes
// when Claude goes ahead on a non-blocking question, and what happens when the
// user keeps or changes that default. Each decision mirrors a docs/adr/ file
// that is published like any other artifact.

const Q = require('./questions');
const { ValidationError } = Q;

const SOURCES = ['user_answer', 'claude', 'assumed', 'requirement'];
const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const pad = (n) => String(n).padStart(3, '0');
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'decision';

// First sentence, capped, so it passes the header.summary rule.
function oneSentence(text, max = 200) {
  const first = String(text).replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/)[0];
  return first.length > max ? first.slice(0, max - 1).trimEnd() + '…' : first;
}

class DecisionService {
  constructor(daemon) { this.d = daemon; }

  get store() { return this.d.store; }

  view(dec) {
    if (!dec) return null;
    const q = dec.question_id ? this.store.getQuestion(dec.question_id) : null;
    const art = dec.artifact_id ? this.store.getArtifact(dec.artifact_id) : null;
    const sup = dec.superseded_by ? this.store.getDecision(dec.superseded_by) : null;
    const session = dec.session_id ? this.store.getSession(dec.session_id) : null;
    return {
      ...dec,
      adr: `ADR-${pad(dec.number)}`,
      artifact_path: art ? art.path : null,
      question_title: q ? q.title : null,
      superseded_by_number: sup ? sup.number : null,
      session_label: session ? session.label : null,
    };
  }

  list() { return this.store.listDecisions().map((d) => this.view(d)); }

  adrData(dec) {
    return {
      context: [dec.context || dec.title, dec.rationale ? `Rationale: ${dec.rationale}` : ''].filter(Boolean).join('\n\n'),
      decision: dec.decision,
      alternatives: (dec.alternatives || []).map((a) => ({ option: a.option, why_not: a.why_not || 'Not chosen' })),
      consequences: dec.consequences || 'Not stated.',
      status: dec.status,
    };
  }

  // Writes or rewrites docs/adr/NNN-title.md through the artifact pipeline.
  publishAdr(dec, session) {
    const svc = this.d.artifacts;
    const existing = dec.artifact_id ? this.store.getArtifact(dec.artifact_id) : null;
    const path = existing ? existing.path : `docs/adr/${pad(dec.number)}-${slug(dec.title)}.md`;
    const title = `ADR-${pad(dec.number)}: ${dec.title}`;
    const data = this.adrData(dec);
    const r = svc.templates.render('adr', title, data);
    if (r.errors.length) throw new ValidationError(r.errors);
    const out = svc.publishNormalized({
      path, kind: 'adr', category: 'engineering', title,
      header: { summary: oneSentence(`${dec.title}: ${dec.decision}`), needs_input: [], changes: existing ? [`Now ${dec.status}`] : [] },
      reading_guide: { must_read: ['Decision'], skim: ['Alternatives considered'], skip: [] },
      body: r.body, body_format: 'markdown', template: 'adr', data,
    }, session || null, {});
    // A decision is already settled, so its record is not waiting for review.
    if (dec.status !== 'provisional') this.store.updateArtifact(out.artifact_id, { approved_version: out.version, status: 'approved' });
    return out;
  }

  announce(dec, type) {
    const v = this.view(this.store.getDecision(dec.id));
    this.d.broadcast(type, v);
    this.d.broadcast('project.updated', this.d.projectView());
    return v;
  }

  // ---- record_decision -----------------------------------------------------------

  record(args, session) {
    const errors = [];
    const a = args && typeof args === 'object' ? args : {};
    if (!isStr(a.title)) errors.push('title is required: what was decided, in a few words');
    if (!isStr(a.decision)) errors.push('decision is required: the choice, in a sentence');
    if (!isStr(a.rationale)) errors.push('rationale is required: why this choice');
    const q = isStr(a.question_id) ? this.store.getQuestion(a.question_id) : null;
    if (isStr(a.question_id) && !q) errors.push(`question_id ${a.question_id} is not a known question`);
    let source = a.source;
    if (source === undefined) source = q && q.status === 'answered' && q.decided_by === 'user' ? 'user_answer' : 'claude';
    if (!SOURCES.includes(source)) errors.push(`source must be one of ${SOURCES.join(', ')}`);
    let alternatives = [];
    if (a.alternatives !== undefined) {
      if (!Array.isArray(a.alternatives)) errors.push('alternatives must be a list of {option, why_not}');
      else {
        alternatives = a.alternatives.map((x, i) => {
          if (typeof x === 'string') return { option: x, why_not: 'Not chosen' };
          if (x && isStr(x.option)) return { option: x.option.trim(), why_not: isStr(x.why_not) ? x.why_not.trim() : 'Not chosen' };
          errors.push(`alternatives[${i}] needs an option`);
          return null;
        }).filter(Boolean);
      }
    }
    let target = null;
    if (a.supersedes !== undefined && a.supersedes !== null) {
      target = this.store.decisionByNumber(Number(a.supersedes));
      if (!target) errors.push(`supersedes: there is no ADR-${pad(Number(a.supersedes) || 0)}`);
      else if (target.status === 'superseded') errors.push(`supersedes: ADR-${pad(target.number)} is already superseded`);
    }
    if (errors.length) throw new ValidationError(errors);

    // A question can carry one decision: a provisional one is settled, not duplicated.
    const existing = q ? this.store.decisionForQuestion(q.id) : null;
    let dec;
    if (existing) {
      dec = this.store.updateDecision(existing.id, {
        title: a.title.trim(), decision: a.decision.trim(), rationale: a.rationale.trim(),
        consequences: isStr(a.consequences) ? a.consequences.trim() : existing.consequences,
        status: 'accepted', source, decided_by: source === 'user_answer' ? 'user' : 'claude',
        stack_tag: isStr(a.stack_tag) ? a.stack_tag.trim() : existing.stack_tag,
      });
    } else {
      dec = this.store.addDecision({
        title: a.title.trim(), decision: a.decision.trim(), context: isStr(a.context) ? a.context.trim() : q ? (q.body || q.title) : null,
        alternatives, rationale: a.rationale.trim(), consequences: isStr(a.consequences) ? a.consequences.trim() : null,
        source, question_id: q ? q.id : null, session_id: session ? session.id : null,
        status: source === 'assumed' ? 'provisional' : 'accepted', stack_tag: isStr(a.stack_tag) ? a.stack_tag.trim() : null,
        decided_by: source === 'user_answer' ? 'user' : 'claude',
      });
    }
    const out = this.publishAdr(dec, session);
    dec = this.store.updateDecision(dec.id, { artifact_id: out.artifact_id });
    if (target) {
      this.store.updateDecision(target.id, { status: 'superseded', superseded_by: dec.id });
      try { this.publishAdr(this.store.getDecision(target.id), session); } catch (err) { this.d.log('could not republish superseded ADR', err.message); }
    }
    this.d.logActivity('decision.recorded', session ? session.id : null, {
      decision_id: dec.id, text: `${session ? session.label : 'Claude'} recorded ADR-${pad(dec.number)}: ${dec.title}${target ? ` (supersedes ADR-${pad(target.number)})` : ''}`,
    });
    this.announce(dec, 'decision.recorded');
    return { adr: `ADR-${pad(dec.number)}`, number: dec.number, status: dec.status, path: out.path, artifact_id: out.artifact_id, ...(target ? { superseded: `ADR-${pad(target.number)}` } : {}) };
  }

  // ---- non-blocking questions --------------------------------------------------

  describeChoice(q, value) {
    const label = Q.labelOf(q, value);
    return Array.isArray(label) ? label.join(', ') : label || (typeof value === 'string' ? value : '');
  }

  provisional(q, session) {
    const picked = this.describeChoice(q, q.recommended);
    const chosen = new Set(Array.isArray(q.recommended) ? q.recommended : [q.recommended]);
    const dec = this.store.addDecision({
      title: q.title, decision: `Go with ${picked || 'the default'}`, context: q.body || q.title,
      alternatives: q.options.filter((o) => !chosen.has(o.id)).map((o) => ({ option: o.label, why_not: o.detail || 'Not chosen' })),
      rationale: 'Claude went ahead with its recommended option while waiting for the user; they can keep or change it.',
      source: 'assumed', question_id: q.id, session_id: session.id, status: 'provisional', decided_by: 'claude',
    });
    const out = this.publishAdr(dec, session);
    this.store.updateDecision(dec.id, { artifact_id: out.artifact_id });
    this.announce(dec, 'decision.recorded');
    return dec;
  }

  // The user kept or changed Claude's default: the decision is now theirs.
  settle(q, changed) {
    const dec = this.store.decisionForQuestion(q.id);
    if (!dec) return null;
    const picked = this.describeChoice(q, q.answer);
    const updated = this.store.updateDecision(dec.id, {
      decision: changed ? `Go with ${picked}` : dec.decision,
      status: 'accepted', source: 'user_answer', decided_by: 'user',
      rationale: `${changed ? 'The user changed Claude\'s default.' : 'The user kept Claude\'s default.'}${q.note ? ` Note: ${q.note}` : ''}`,
    });
    if (changed) {
      const chosen = new Set(Array.isArray(q.answer) ? q.answer : [q.answer]);
      this.store.db.prepare('UPDATE decisions SET alternatives_json = ? WHERE id = ?').run(JSON.stringify(
        q.options.filter((o) => !chosen.has(o.id)).map((o) => ({ option: o.label, why_not: o.detail || 'Not chosen' }))), dec.id);
    }
    try { this.publishAdr(this.store.getDecision(dec.id), null); } catch (err) { this.d.log('could not republish ADR', err.message); }
    this.announce(updated, 'decision.updated');
    return updated;
  }
}

module.exports = { DecisionService, SOURCES, pad, oneSentence };
