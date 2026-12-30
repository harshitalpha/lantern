'use strict';
// The plan (update_progress), test results (read from real runs by a hook)
// with Claude's plain-English descriptions (describe_tests), and which files
// each session touched (so a rollback can name the code to revert).

const { PHASES } = require('./config');
const { newId } = require('./store');
const { ValidationError } = require('./questions');

const STATUSES = ['todo', 'in_progress', 'in_review', 'blocked', 'done'];
const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const now = () => new Date().toISOString();

class WorkService {
  constructor(daemon) {
    this.d = daemon;
    this.db = daemon.store.db;
    this.lastPlanUpdate = new Map(); // session id -> ISO time
    this.reminded = new Map();
  }

  // ---- plan ----------------------------------------------------------------------

  update(session, args) {
    const a = args && typeof args === 'object' ? args : {};
    const errors = [];
    const items = a.items === undefined ? [] : a.items;
    if (!Array.isArray(items)) errors.push('items must be a list of {title, status}');
    if (items && items.length && !PHASES.some((p) => p.id === a.phase)) errors.push(`phase must be one of ${PHASES.map((p) => p.id).join(', ')}`);
    const clean = [];
    (Array.isArray(items) ? items : []).forEach((it, i) => {
      const title = it && (typeof it === 'string' ? it : it.title);
      const status = it && typeof it === 'object' && it.status ? it.status : 'todo';
      if (!isStr(title)) errors.push(`items[${i}].title is required`);
      else if (!STATUSES.includes(status)) errors.push(`items[${i}].status must be one of ${STATUSES.join(', ')}`);
      else clean.push({ title: title.trim().slice(0, 200), status });
    });
    if (a.current_activity !== undefined && a.current_activity !== null && !isStr(a.current_activity)) errors.push('current_activity must be a short sentence');
    if (!clean.length && !isStr(a.current_activity)) errors.push('send items, a current_activity, or both');
    const art = isStr(a.artifact_path) ? this.d.store.artifactByPath(a.artifact_path.trim()) : null;
    if (errors.length) throw new ValidationError(errors);

    const changes = [];
    for (const it of clean) {
      const row = this.db.prepare('SELECT * FROM progress_items WHERE phase = ? AND lower(title) = lower(?)').get(a.phase, it.title);
      if (row) {
        if (row.status !== it.status) {
          this.db.prepare('UPDATE progress_items SET status = ?, session_id = ?, artifact_id = COALESCE(?, artifact_id), updated_at = ? WHERE id = ?')
            .run(it.status, session.id, art ? art.id : null, now(), row.id);
          changes.push(`${row.title} → ${it.status.replace('_', ' ')}`);
        }
      } else {
        this.d.store.addProgressItem({ phase: a.phase, title: it.title, status: it.status, session_id: session.id, artifact_id: art ? art.id : null });
        changes.push(`${it.title} (${it.status.replace('_', ' ')})`);
      }
    }
    if (isStr(a.current_activity)) this.d.setSessionStatus(session.id, session.status === 'waiting_on_user' ? 'waiting_on_user' : 'active', a.current_activity.trim().slice(0, 200));
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now(), session.id);
    this.lastPlanUpdate.set(session.id, now());
    if (changes.length) this.d.logActivity('progress.updated', session.id, { text: `${session.label}: ${changes.slice(0, 3).join('; ')}${changes.length > 3 ? ` (+${changes.length - 3} more)` : ''}` });
    const view = this.plan();
    this.d.broadcast('progress.updated', view);
    this.d.broadcast('project.updated', this.d.projectView());
    return { ok: true, phase: this.d.store.getProject().phase, tasks: view.phases.map((p) => ({ phase: p.id, done: p.items.filter((i) => i.status === 'done').length, total: p.items.length })) };
  }

  plan() {
    const rows = this.db.prepare(`SELECT p.*, s.label AS session_label FROM progress_items p LEFT JOIN sessions s ON s.id = p.session_id
      ORDER BY p.position, p.rowid`).all();
    const art = new Map(this.d.store.listArtifacts().map((a) => [a.id, a.path]));
    return {
      current_phase: this.d.store.getProject().phase,
      phases: PHASES.map((ph) => ({
        id: ph.id,
        name: ph.name,
        items: rows.filter((r) => r.phase === ph.id).map((r) => ({
          id: r.id, title: r.title, status: r.status, session_id: r.session_id, session_label: r.session_label || null,
          artifact_id: r.artifact_id, artifact_path: r.artifact_id ? art.get(r.artifact_id) || null : null, updated_at: r.updated_at,
        })),
      })),
      sessions: this.d.store.liveSessions().map((s) => ({ ...this.d.sessionView(s), tasks_in_progress: rows.filter((r) => r.session_id === s.id && r.status === 'in_progress').map((r) => r.title) })),
    };
  }

  // ---- tests -----------------------------------------------------------------------

  caseFor(name, file) {
    const row = this.db.prepare('SELECT * FROM test_cases WHERE name = ? AND COALESCE(file, \'\') = COALESCE(?, \'\')').get(name, file || null);
    if (row) return row;
    if (!file) {
      // Claude often names a test without its file: use the one test with that name, if it is unambiguous.
      const same = this.db.prepare('SELECT * FROM test_cases WHERE name = ?').all(name);
      if (same.length === 1) return same[0];
    }
    const id = newId('tc');
    this.db.prepare('INSERT INTO test_cases (id, name, file) VALUES (?, ?, ?)').run(id, name, file || null);
    return this.db.prepare('SELECT * FROM test_cases WHERE id = ?').get(id);
  }

  ingestRuns(session, body) {
    const runs = Array.isArray(body.runs) ? body.runs.slice(0, 5000) : [];
    let pass = 0; let fail = 0; let skip = 0;
    const at = now();
    for (const r of runs) {
      if (!isStr(r.name) || !['pass', 'fail', 'skip'].includes(r.status)) continue;
      const c = this.caseFor(String(r.name).slice(0, 300), r.file ? String(r.file).slice(0, 300) : null);
      if (session && !c.written_by_session) this.db.prepare('UPDATE test_cases SET written_by_session = ? WHERE id = ?').run(session.id, c.id);
      this.db.prepare('INSERT INTO test_runs (id, test_case_id, status, duration_ms, error, run_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(newId('tr'), c.id, r.status, Math.round(Number(r.duration_ms) || 0), r.status === 'fail' ? String(r.error || 'failed').slice(0, 8000) : null, at);
      if (r.status === 'pass') pass++; else if (r.status === 'fail') fail++; else skip++;
    }
    if (!pass && !fail && !skip) return { recorded: 0 };
    const text = `${session ? session.label : 'Claude'} ran tests: ${pass} passed${fail ? `, ${fail} failed` : ''}${skip ? `, ${skip} skipped` : ''}`;
    this.d.logActivity('tests.ran', session ? session.id : null, { text, pass, fail, skip });
    this.d.broadcast('tests.updated', this.testsView());
    return { recorded: pass + fail + skip, pass, fail, skip };
  }

  describe(args) {
    const a = args && typeof args === 'object' ? args : {};
    const errors = [];
    const tests = Array.isArray(a.tests) ? a.tests : [];
    if (a.tests !== undefined && !Array.isArray(a.tests)) errors.push('tests must be a list');
    tests.forEach((t, i) => {
      if (!t || !isStr(t.name)) errors.push(`tests[${i}].name is required`);
      else if (!isStr(t.checks)) errors.push(`tests[${i}].checks is required: one plain-English line on what it checks`);
    });
    if (a.uncovered !== undefined && !Array.isArray(a.uncovered)) errors.push('uncovered must be a list of {requirement, source}');
    if (!tests.length && a.uncovered === undefined) errors.push('send tests, uncovered, or both');
    if (errors.length) throw new ValidationError(errors);
    for (const t of tests) {
      const c = this.caseFor(t.name.trim(), isStr(t.file) ? t.file.trim() : null);
      this.db.prepare('UPDATE test_cases SET checks = ?, covers = COALESCE(?, covers), skip_reason = ?, verdict = COALESCE(?, verdict) WHERE id = ?')
        .run(t.checks.trim().slice(0, 400), isStr(t.covers) ? t.covers.trim() : null, isStr(t.skip_reason) ? t.skip_reason.trim() : null, isStr(t.verdict) ? t.verdict.trim().slice(0, 1000) : null, c.id);
    }
    if (Array.isArray(a.uncovered)) {
      this.db.prepare('DELETE FROM uncovered_requirements').run();
      for (const u of a.uncovered) if (u && isStr(u.requirement)) {
        this.db.prepare('INSERT INTO uncovered_requirements (id, requirement, source) VALUES (?, ?, ?)').run(newId('u'), u.requirement.trim(), isStr(u.source) ? u.source.trim() : null);
      }
    }
    this.d.broadcast('tests.updated', this.testsView());
    return { ok: true, described: tests.length };
  }

  testsView() {
    const rows = this.db.prepare(`SELECT c.*, s.label AS session_label,
        r.status AS run_status, r.duration_ms, r.error, r.run_at
      FROM test_cases c LEFT JOIN sessions s ON s.id = c.written_by_session
      LEFT JOIN test_runs r ON r.id = (SELECT id FROM test_runs WHERE test_case_id = c.id ORDER BY run_at DESC, rowid DESC LIMIT 1)
      ORDER BY c.file, c.name`).all();
    const files = new Map();
    const totals = { pass: 0, fail: 0, skip: 0, not_run: 0, total: rows.length };
    for (const r of rows) {
      const status = r.run_status || (r.skip_reason ? 'skip' : 'not_run');
      totals[status] = (totals[status] || 0) + 1;
      const key = r.file || '(unknown file)';
      if (!files.has(key)) files.set(key, []);
      files.get(key).push({
        id: r.id, name: r.name, status, checks: r.checks, covers: r.covers, skip_reason: r.skip_reason, verdict: r.verdict,
        duration_ms: r.duration_ms, error: r.error, run_at: r.run_at, session_label: r.session_label,
      });
    }
    const failing = rows.filter((r) => r.run_status === 'fail');
    return {
      totals,
      last_run_at: rows.reduce((m, r) => (r.run_at && r.run_at > m ? r.run_at : m), '') || null,
      uncovered: this.db.prepare('SELECT requirement, source FROM uncovered_requirements ORDER BY rowid').all(),
      undescribed: rows.filter((r) => !r.checks).length,
      failing_without_verdict: failing.filter((r) => !r.verdict).length,
      files: [...files.entries()].map(([file, tests]) => ({ file, tests, failing: tests.filter((t) => t.status === 'fail').length })),
    };
  }

  // ---- files touched ---------------------------------------------------------------

  touched(session, file, tool) {
    if (!session || !isStr(file)) return;
    this.db.prepare('INSERT INTO file_touches (id, session_id, path, tool, at) VALUES (?, ?, ?, ?, ?)').run(newId('ft'), session.id, file, tool || null, now());
  }

  // Code edits by this session that the plan has not caught up with.
  unplannedEdits(sessionId, sessionStartedAt) {
    const since = [this.lastPlanUpdate.get(sessionId), this.reminded.get(sessionId), sessionStartedAt].filter(Boolean).sort().pop();
    return this.db.prepare('SELECT COUNT(DISTINCT path) AS n FROM file_touches WHERE session_id = ? AND at > ?').get(sessionId, since).n;
  }

  // Code files written since `sinceIso`, newest activity last, with how often.
  touchedSince(sinceIso) {
    return this.db.prepare(`SELECT path, COUNT(*) AS n, MIN(at) AS first, s.label AS session_label FROM file_touches f
      LEFT JOIN sessions s ON s.id = f.session_id WHERE at >= ? GROUP BY path ORDER BY first`).all(sinceIso);
  }
}

module.exports = { WorkService, STATUSES };
