'use strict';
// lantern.db: one SQLite file per project. Only the daemon opens it, so there
// is a single writer; hooks and MCP servers go through the daemon's HTTP API.

const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const { PHASES } = require('./config');

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  summary TEXT,
  phase TEXT,
  stack_json TEXT NOT NULL DEFAULT '[]',
  preferences_json TEXT NOT NULL DEFAULT '{}',
  overrides_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  claude_session_id TEXT UNIQUE,
  label TEXT NOT NULL,
  terminal TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  current_activity TEXT,
  claude_pid INTEGER,
  source TEXT,
  transcript_path TEXT,
  started_at TEXT NOT NULL,
  last_seen_at TEXT,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  batch_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  recommended TEXT,
  blocking INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open',
  answer_json TEXT,
  note TEXT,
  decided_by TEXT,
  artifact_id TEXT,
  context_json TEXT,
  timeout_seconds INTEGER,
  on_timeout TEXT,
  deadline_at TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS questions_status ON questions(status, created_at);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  category TEXT,
  title TEXT,
  template TEXT,
  current_version INTEGER NOT NULL DEFAULT 0,
  approved_version INTEGER,
  status TEXT NOT NULL DEFAULT 'draft',
  session_id TEXT
);
CREATE TABLE IF NOT EXISTS artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  header_json TEXT,
  reading_guide_json TEXT,
  data_json TEXT,
  body_hash TEXT,
  revision_ref TEXT,
  restored_from INTEGER,
  session_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (artifact_id, version)
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version INTEGER,
  page TEXT,
  anchor_json TEXT,
  body TEXT NOT NULL,
  author TEXT NOT NULL,
  parent_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  decision TEXT,
  context TEXT,
  alternatives_json TEXT,
  rationale TEXT,
  consequences TEXT,
  source TEXT,
  question_id TEXT,
  session_id TEXT,
  status TEXT NOT NULL DEFAULT 'accepted',
  superseded_by TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  target_session_id TEXT,
  broadcast INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL,
  body TEXT NOT NULL,
  artifact_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE TABLE IF NOT EXISTS progress_items (
  id TEXT PRIMARY KEY,
  phase TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo',
  session_id TEXT,
  artifact_id TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS test_cases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file TEXT,
  checks TEXT,
  covers TEXT,
  skip_reason TEXT,
  written_by_session TEXT
);
CREATE TABLE IF NOT EXISTS test_runs (
  id TEXT PRIMARY KEY,
  test_case_id TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  error TEXT,
  run_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_created ON events(created_at);
`;

const now = () => new Date().toISOString();
const json = (v) => (v === undefined ? null : JSON.stringify(v));
const parse = (s, fallback = null) => {
  if (s === null || s === undefined) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};

function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(5).toString('hex');
}

// Session A, B, ... Z, AA, AB, ...
function labelFor(n) {
  let s = '';
  let i = n;
  do { s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26) - 1; } while (i >= 0);
  return 'Session ' + s;
}

class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  // Databases created by v0 lack the columns later slices need.
  migrate() {
    const has = (table, col) => this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    if (!has('messages', 'payload_json')) this.db.exec('ALTER TABLE messages ADD COLUMN payload_json TEXT');
    if (!has('messages', 'kind')) this.db.exec('ALTER TABLE messages ADD COLUMN kind TEXT');
    if (!has('test_cases', 'verdict')) this.db.exec('ALTER TABLE test_cases ADD COLUMN verdict TEXT');
    this.db.exec(`CREATE TABLE IF NOT EXISTS message_deliveries (message_id TEXT NOT NULL, session_id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (message_id, session_id));
      CREATE TABLE IF NOT EXISTS uncovered_requirements (id TEXT PRIMARY KEY, requirement TEXT NOT NULL, source TEXT);
      CREATE TABLE IF NOT EXISTS file_touches (id TEXT PRIMARY KEY, session_id TEXT, path TEXT NOT NULL, tool TEXT, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS file_touches_at ON file_touches(at);`);
    if (!has('decisions', 'stack_tag')) this.db.exec('ALTER TABLE decisions ADD COLUMN stack_tag TEXT');
    if (!has('decisions', 'artifact_id')) this.db.exec('ALTER TABLE decisions ADD COLUMN artifact_id TEXT');
    if (!has('decisions', 'decided_by')) this.db.exec('ALTER TABLE decisions ADD COLUMN decided_by TEXT');
    if (!has('questions', 'collected')) this.db.exec('ALTER TABLE questions ADD COLUMN collected INTEGER NOT NULL DEFAULT 0');
    if (!has('artifacts', 'updated_at')) this.db.exec('ALTER TABLE artifacts ADD COLUMN updated_at TEXT');
  }

  close() { this.db.close(); }

  // ---- project -----------------------------------------------------------

  ensureProject({ id, name, root }) {
    const row = this.db.prepare('SELECT id FROM project LIMIT 1').get();
    if (!row) {
      this.db.prepare('INSERT INTO project (id, name, root_path, updated_at) VALUES (?, ?, ?, ?)')
        .run(id || newId('p'), name, root, now());
    } else {
      this.db.prepare('UPDATE project SET name = ?, root_path = ? WHERE id = ?').run(name, root, row.id);
    }
  }

  // The project row is derived from other data (PRD summary, plan, accepted
  // decisions); the user's edits are stored as overrides and win.
  getProject() {
    const row = this.db.prepare('SELECT * FROM project LIMIT 1').get();
    if (!row) return null;
    const overrides = parse(row.overrides_json, {});
    const derived = {
      summary: this.derivedSummary(),
      phase: this.derivedPhase(),
      stack: this.derivedStack(),
    };
    const pick = (k) => (overrides[k] !== undefined && overrides[k] !== null ? overrides[k] : derived[k]);
    return {
      id: row.id,
      name: overrides.name || row.name,
      root_path: row.root_path,
      summary: pick('summary'),
      phase: pick('phase'),
      stack: pick('stack') || [],
      preferences: parse(row.preferences_json, {}),
      overrides,
      derived,
    };
  }

  patchProjectOverrides(patch) {
    const row = this.db.prepare('SELECT id, overrides_json FROM project LIMIT 1').get();
    const overrides = parse(row.overrides_json, {});
    for (const key of ['name', 'summary', 'phase', 'stack']) {
      if (!(key in patch)) continue;
      if (patch[key] === null || patch[key] === '') delete overrides[key];
      else overrides[key] = patch[key];
    }
    this.db.prepare('UPDATE project SET overrides_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(overrides), now(), row.id);
    return this.getProject();
  }

  derivedSummary() {
    // Filled from the PRD's header.summary once artifacts exist (v1).
    const row = this.db.prepare(`
      SELECT v.header_json FROM artifacts a
      JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = COALESCE(a.approved_version, a.current_version)
      WHERE a.kind = 'prd' ORDER BY v.created_at DESC LIMIT 1`).get();
    const header = row ? parse(row.header_json, {}) : null;
    return header && header.summary ? header.summary : null;
  }

  derivedPhase() {
    const rows = this.db.prepare("SELECT phase, status FROM progress_items").all();
    if (!rows.length) return null;
    for (const ph of PHASES) {
      if (rows.some((r) => r.phase === ph.id && r.status !== 'done')) return ph.id;
    }
    return PHASES[PHASES.length - 1].id;
  }

  derivedStack() {
    const rows = this.db.prepare("SELECT stack_tag FROM decisions WHERE status = 'accepted' AND stack_tag IS NOT NULL ORDER BY number").all();
    return [...new Set(rows.map((r) => r.stack_tag))];
  }

  // ---- sessions ----------------------------------------------------------

  getSession(id) {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) || null;
  }

  sessionByClaudeId(claudeSessionId) {
    if (!claudeSessionId) return null;
    return this.db.prepare('SELECT * FROM sessions WHERE claude_session_id = ?').get(claudeSessionId) || null;
  }

  latestLiveSessionForPid(pid) {
    if (!pid) return null;
    return this.db.prepare(`SELECT * FROM sessions WHERE claude_pid = ? AND status != 'ended'
      ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(pid) || null;
  }

  listSessions({ includeEnded = true } = {}) {
    const where = includeEnded ? '' : "WHERE status != 'ended'";
    return this.db.prepare(`SELECT * FROM sessions ${where} ORDER BY started_at ASC, rowid ASC`).all();
  }

  liveSessions() {
    return this.listSessions({ includeEnded: false });
  }

  createSession({ claude_session_id, claude_pid, terminal, source, transcript_path }) {
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
    const s = {
      id: newId('s'),
      claude_session_id: claude_session_id || null,
      label: labelFor(count),
      terminal: terminal || null,
      status: 'active',
      current_activity: null,
      claude_pid: claude_pid || null,
      source: source || null,
      transcript_path: transcript_path || null,
      started_at: now(),
      last_seen_at: now(),
      ended_at: null,
    };
    this.db.prepare(`INSERT INTO sessions (id, claude_session_id, label, terminal, status, current_activity,
      claude_pid, source, transcript_path, started_at, last_seen_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(s.id, s.claude_session_id, s.label, s.terminal, s.status, s.current_activity, s.claude_pid,
        s.source, s.transcript_path, s.started_at, s.last_seen_at, s.ended_at);
    return s;
  }

  updateSession(id, fields) {
    const allowed = ['claude_session_id', 'terminal', 'status', 'current_activity', 'claude_pid', 'source',
      'transcript_path', 'last_seen_at', 'ended_at'];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (!keys.length) return this.getSession(id);
    const sql = `UPDATE sessions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
    this.db.prepare(sql).run(...keys.map((k) => fields[k] ?? null), id);
    return this.getSession(id);
  }

  // ---- questions ---------------------------------------------------------

  createQuestion(q) {
    const row = {
      id: q.id || newId('q'),
      session_id: q.session_id || null,
      batch_id: q.batch_id || null,
      kind: q.kind,
      title: q.title,
      body: q.body || null,
      options_json: JSON.stringify(q.options || []),
      recommended: json(q.recommended === undefined ? null : q.recommended),
      blocking: q.blocking === false ? 0 : 1,
      context_json: json(q.context),
      timeout_seconds: q.timeout_seconds ?? null,
      on_timeout: q.on_timeout || null,
      deadline_at: q.deadline_at || null,
      created_at: now(),
    };
    this.db.prepare(`INSERT INTO questions (id, session_id, batch_id, kind, title, body, options_json, recommended,
      blocking, context_json, timeout_seconds, on_timeout, deadline_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.session_id, row.batch_id, row.kind, row.title, row.body, row.options_json, row.recommended,
        row.blocking, row.context_json, row.timeout_seconds, row.on_timeout, row.deadline_at, row.created_at);
    return this.getQuestion(row.id);
  }

  getQuestion(id) {
    const row = this.db.prepare(`SELECT q.*, s.label AS session_label FROM questions q
      LEFT JOIN sessions s ON s.id = q.session_id WHERE q.id = ?`).get(id);
    return row ? this.shapeQuestion(row) : null;
  }

  listQuestions({ status = 'open', limit = 200 } = {}) {
    let where = '';
    let order = 'q.created_at DESC';
    const args = [];
    if (status === 'open') {
      where = "WHERE q.status = 'open'";
      order = 'q.blocking DESC, q.created_at ASC';
    } else if (status === 'answered') {
      where = "WHERE q.status IN ('answered', 'timed_out', 'assumed', 'withdrawn')";
      order = 'COALESCE(q.answered_at, q.created_at) DESC';
    } else if (status && status !== 'all') {
      where = 'WHERE q.status = ?';
      args.push(status);
    }
    const rows = this.db.prepare(`SELECT q.*, s.label AS session_label FROM questions q
      LEFT JOIN sessions s ON s.id = q.session_id ${where} ORDER BY ${order} LIMIT ?`).all(...args, limit);
    return rows.map((r) => this.shapeQuestion(r));
  }

  // Moves an open question to a final state. Returns null if it was no
  // longer open (someone else answered first), so callers never double-apply.
  resolveQuestion(id, { status, answer, note, decided_by }) {
    const res = this.db.prepare(`UPDATE questions SET status = ?, answer_json = ?, note = ?, decided_by = ?,
      answered_at = ? WHERE id = ? AND status = 'open'`)
      .run(status, json(answer === undefined ? null : answer), note || null, decided_by || null, now(), id);
    return res.changes === 1 ? this.getQuestion(id) : null;
  }

  dueQuestions(nowIso) {
    return this.db.prepare(`SELECT id FROM questions WHERE status = 'open' AND deadline_at IS NOT NULL
      AND deadline_at <= ?`).all(nowIso).map((r) => r.id);
  }

  openBlockingForSession(sessionId) {
    return this.db.prepare(`SELECT id, title FROM questions WHERE session_id = ? AND status = 'open'
      AND blocking = 1 ORDER BY created_at ASC`).all(sessionId);
  }

  shapeQuestion(r) {
    return {
      id: r.id,
      session_id: r.session_id,
      session_label: r.session_label || null,
      batch_id: r.batch_id,
      kind: r.kind,
      title: r.title,
      body: r.body,
      options: parse(r.options_json, []),
      recommended: parse(r.recommended, null),
      blocking: !!r.blocking,
      status: r.status,
      answer: parse(r.answer_json, null),
      note: r.note,
      decided_by: r.decided_by,
      artifact_id: r.artifact_id,
      context: parse(r.context_json, null),
      timeout_seconds: r.timeout_seconds,
      on_timeout: r.on_timeout,
      deadline_at: r.deadline_at,
      created_at: r.created_at,
      answered_at: r.answered_at,
    };
  }

  // ---- decisions -------------------------------------------------------------

  recentDecisions(limit = 10) {
    return this.db.prepare(`SELECT number, title, decision, status, source, created_at FROM decisions
      ORDER BY number DESC LIMIT ?`).all(limit);
  }

  shapeDecision(r) {
    return r && {
      id: r.id, number: r.number, title: r.title, decision: r.decision, context: r.context,
      alternatives: parse(r.alternatives_json, []), rationale: r.rationale, consequences: r.consequences,
      source: r.source, question_id: r.question_id, session_id: r.session_id, status: r.status,
      superseded_by: r.superseded_by, stack_tag: r.stack_tag, artifact_id: r.artifact_id, decided_by: r.decided_by,
      created_at: r.created_at,
    };
  }

  getDecision(id) {
    return this.shapeDecision(this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id));
  }

  decisionByNumber(n) {
    return this.shapeDecision(this.db.prepare('SELECT * FROM decisions WHERE number = ?').get(n));
  }

  decisionForQuestion(questionId) {
    return this.shapeDecision(this.db.prepare('SELECT * FROM decisions WHERE question_id = ?').get(questionId));
  }

  listDecisions() {
    return this.db.prepare('SELECT * FROM decisions ORDER BY number DESC').all().map((r) => this.shapeDecision(r));
  }

  addDecision(d) {
    const id = newId('d');
    const number = this.db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM decisions').get().n;
    this.db.prepare(`INSERT INTO decisions (id, number, title, decision, context, alternatives_json, rationale, consequences,
      source, question_id, session_id, status, stack_tag, artifact_id, decided_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, number, d.title, d.decision, d.context || null, json(d.alternatives || []), d.rationale || null, d.consequences || null,
        d.source || null, d.question_id || null, d.session_id || null, d.status || 'accepted', d.stack_tag || null,
        d.artifact_id || null, d.decided_by || null, now());
    return this.getDecision(id);
  }

  updateDecision(id, fields) {
    const allowed = ['title', 'decision', 'context', 'rationale', 'consequences', 'status', 'superseded_by', 'stack_tag', 'artifact_id', 'decided_by', 'source'];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (keys.length) this.db.prepare(`UPDATE decisions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k] ?? null), id);
    return this.getDecision(id);
  }

  // Non-blocking answers Claude has not read yet.
  uncollectedAnswers(sessionId, ids) {
    const rows = ids && ids.length
      ? this.db.prepare(`SELECT q.*, s.label AS session_label FROM questions q LEFT JOIN sessions s ON s.id = q.session_id
          WHERE q.blocking = 0 AND q.status != 'open' AND q.id IN (${ids.map(() => '?').join(',')})`).all(...ids)
      : this.db.prepare(`SELECT q.*, s.label AS session_label FROM questions q LEFT JOIN sessions s ON s.id = q.session_id
          WHERE q.blocking = 0 AND q.status != 'open' AND q.collected = 0 AND q.session_id = ? ORDER BY q.answered_at`).all(sessionId);
    return rows.map((r) => this.shapeQuestion(r));
  }

  markCollected(ids) {
    for (const id of ids) this.db.prepare('UPDATE questions SET collected = 1 WHERE id = ?').run(id);
  }

  openNonBlockingCount(sessionId) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM questions WHERE session_id = ? AND blocking = 0 AND status = 'open'").get(sessionId).n;
  }

  progressItems() {
    return this.db.prepare('SELECT phase, title, status, session_id FROM progress_items ORDER BY phase, position').all();
  }

  // ---- artifacts -----------------------------------------------------------

  shapeArtifact(r) {
    return r && {
      id: r.id,
      path: r.path,
      kind: r.kind,
      category: r.category,
      title: r.title,
      template: r.template,
      current_version: r.current_version,
      approved_version: r.approved_version,
      status: r.status,
      session_id: r.session_id,
      session_label: r.session_label || null,
      updated_at: r.updated_at,
    };
  }

  getArtifact(id) {
    return this.shapeArtifact(this.db.prepare(`SELECT a.*, s.label AS session_label FROM artifacts a
      LEFT JOIN sessions s ON s.id = a.session_id WHERE a.id = ?`).get(id));
  }

  artifactByPath(p) {
    const row = this.db.prepare('SELECT id FROM artifacts WHERE path = ?').get(p);
    return row ? this.getArtifact(row.id) : null;
  }

  listArtifacts() {
    return this.db.prepare(`SELECT a.*, s.label AS session_label FROM artifacts a
      LEFT JOIN sessions s ON s.id = a.session_id ORDER BY COALESCE(a.updated_at, '') DESC, a.rowid DESC`)
      .all().map((r) => this.shapeArtifact(r));
  }

  createArtifact({ path, kind, category, title, session_id, template }) {
    const id = newId('art');
    this.db.prepare(`INSERT INTO artifacts (id, path, kind, category, title, template, session_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, path, kind, category || null, title, template || null, session_id || null, now());
    return this.getArtifact(id);
  }

  updateArtifact(id, fields) {
    const allowed = ['kind', 'category', 'title', 'template', 'current_version', 'approved_version', 'status', 'session_id', 'updated_at'];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (keys.length) {
      this.db.prepare(`UPDATE artifacts SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
        .run(...keys.map((k) => fields[k] ?? null), id);
    }
    return this.getArtifact(id);
  }

  addVersion(v) {
    const id = newId('v');
    this.db.prepare(`INSERT INTO artifact_versions (id, artifact_id, version, header_json, reading_guide_json,
      data_json, body_hash, revision_ref, restored_from, session_id, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, v.artifact_id, v.version, json(v.header), json(v.reading_guide), json(v.data), v.body_hash,
        v.revision_ref, v.restored_from ?? null, v.session_id || null, v.summary || null, now());
    return this.getVersion(v.artifact_id, v.version);
  }

  shapeVersion(r) {
    return r && {
      id: r.id,
      artifact_id: r.artifact_id,
      version: r.version,
      header: parse(r.header_json, {}),
      reading_guide: parse(r.reading_guide_json, {}),
      data: parse(r.data_json, null),
      body_hash: r.body_hash,
      revision_ref: r.revision_ref,
      restored_from: r.restored_from,
      session_id: r.session_id,
      session_label: r.session_label || null,
      summary: r.summary,
      created_at: r.created_at,
    };
  }

  getVersion(artifactId, version) {
    return this.shapeVersion(this.db.prepare(`SELECT v.*, s.label AS session_label FROM artifact_versions v
      LEFT JOIN sessions s ON s.id = v.session_id WHERE v.artifact_id = ? AND v.version = ?`).get(artifactId, version));
  }

  listVersions(artifactId) {
    return this.db.prepare(`SELECT v.*, s.label AS session_label FROM artifact_versions v
      LEFT JOIN sessions s ON s.id = v.session_id WHERE v.artifact_id = ? ORDER BY v.version DESC`)
      .all(artifactId).map((r) => this.shapeVersion(r));
  }

  // ---- comments ------------------------------------------------------------

  shapeComment(r) {
    return r && {
      id: r.id,
      artifact_id: r.artifact_id,
      version: r.version,
      page: r.page,
      anchor: parse(r.anchor_json, null),
      body: r.body,
      author: r.author,
      parent_id: r.parent_id,
      status: r.status,
      created_at: r.created_at,
      sent_at: r.sent_at,
    };
  }

  addComment({ artifact_id, version, page, anchor, body, author, parent_id, status }) {
    const id = newId('c');
    this.db.prepare(`INSERT INTO comments (id, artifact_id, version, page, anchor_json, body, author, parent_id, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, artifact_id, version ?? null, page || artifact_id, json(anchor), body, author, parent_id || null,
        status || 'pending', now());
    return this.getComment(id);
  }

  getComment(id) {
    return this.shapeComment(this.db.prepare('SELECT * FROM comments WHERE id = ?').get(id));
  }

  listComments(artifactId) {
    return this.db.prepare('SELECT * FROM comments WHERE artifact_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(artifactId).map((r) => this.shapeComment(r));
  }

  pendingOnPage(page) {
    return this.db.prepare("SELECT * FROM comments WHERE page = ? AND status = 'pending' AND author = 'user' ORDER BY created_at ASC, rowid ASC")
      .all(page).map((r) => this.shapeComment(r));
  }

  pendingCounts() {
    const rows = this.db.prepare("SELECT artifact_id, COUNT(*) AS n FROM comments WHERE status = 'pending' AND author = 'user' GROUP BY artifact_id").all();
    return Object.fromEntries(rows.map((r) => [r.artifact_id, r.n]));
  }

  // Comment ids that went out in a batch Claude has already picked up.
  deliveredCommentIds(artifactId) {
    const ids = new Set();
    const rows = this.db.prepare("SELECT payload_json FROM messages WHERE artifact_id = ? AND kind = 'comment_batch' AND status = 'delivered'").all(artifactId);
    for (const r of rows) for (const c of (parse(r.payload_json, {}) || {}).comments || []) ids.add(c.comment_id);
    return ids;
  }

  setCommentStatus(id, status) {
    const sentAt = status === 'sent' ? now() : null;
    this.db.prepare('UPDATE comments SET status = ?, sent_at = COALESCE(?, sent_at) WHERE id = ?').run(status, sentAt, id);
    return this.getComment(id);
  }

  // ---- messages (the inbox) ------------------------------------------------

  shapeMessage(r) {
    return r && {
      id: r.id,
      target_session_id: r.target_session_id,
      broadcast: !!r.broadcast,
      channel: r.channel,
      kind: r.kind,
      body: r.body,
      artifact_id: r.artifact_id,
      payload: parse(r.payload_json, null),
      status: r.status,
      created_at: r.created_at,
      delivered_at: r.delivered_at,
    };
  }

  queueMessage({ target_session_id, broadcast, channel, kind, body, artifact_id, payload }) {
    const id = newId('m');
    this.db.prepare(`INSERT INTO messages (id, target_session_id, broadcast, channel, kind, body, artifact_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, target_session_id || null, broadcast ? 1 : 0, channel, kind || null, body, artifact_id || null, json(payload), now());
    return this.getMessage(id);
  }

  getMessage(id) {
    return this.shapeMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
  }

  // Messages this session should see: its own, ones addressed to a session that
  // has since ended (so nothing is stranded), and broadcasts it has not had yet
  // (only those sent since it joined; each session gets a broadcast once).
  queuedFor(sessionId) {
    return this.db.prepare(`SELECT m.* FROM messages m LEFT JOIN sessions s ON s.id = m.target_session_id
      WHERE (m.broadcast = 0 AND m.status = 'queued' AND (m.target_session_id = ? OR s.id IS NULL OR s.status = 'ended'))
         OR (m.broadcast = 1 AND m.created_at >= COALESCE((SELECT started_at FROM sessions WHERE id = ?), '')
             AND NOT EXISTS (SELECT 1 FROM message_deliveries d WHERE d.message_id = m.id AND d.session_id = ?))
      ORDER BY m.created_at ASC, m.rowid ASC`).all(sessionId, sessionId, sessionId).map((r) => this.shapeMessage(r));
  }

  // Returns the ids this call really delivered (a concurrent reader may have won).
  markDelivered(ids, sessionId) {
    const at = now();
    const direct = this.db.prepare("UPDATE messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'queued' AND broadcast = 0");
    const broadcast = this.db.prepare('INSERT OR IGNORE INTO message_deliveries (message_id, session_id, at) VALUES (?, ?, ?)');
    return ids.filter((id) => {
      const m = this.getMessage(id);
      if (!m) return false;
      return m.broadcast ? broadcast.run(id, sessionId, at).changes === 1 : direct.run(at, id).changes === 1;
    });
  }

  // ---- plan ------------------------------------------------------------------

  addProgressItem({ phase, title, status, session_id, artifact_id }) {
    const id = newId('t');
    const pos = this.db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM progress_items WHERE phase = ?').get(phase).p;
    this.db.prepare(`INSERT INTO progress_items (id, phase, title, status, session_id, artifact_id, position, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, phase, title, status || 'todo', session_id || null, artifact_id || null, pos, now());
    return id;
  }

  // ---- events ------------------------------------------------------------

  logEvent(type, sessionId, payload) {
    const createdAt = now();
    const res = this.db.prepare('INSERT INTO events (session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(sessionId || null, type, JSON.stringify(payload || {}), createdAt);
    return this.getEvent(Number(res.lastInsertRowid));
  }

  getEvent(id) {
    const r = this.db.prepare(`SELECT e.*, s.label AS session_label FROM events e
      LEFT JOIN sessions s ON s.id = e.session_id WHERE e.id = ?`).get(id);
    return r ? this.shapeEvent(r) : null;
  }

  listEvents({ type, limit = 100 } = {}) {
    // `type` is one prefix or a comma-separated list of prefixes.
    const prefixes = type ? String(type).split(',').map((x) => x.trim()).filter(Boolean) : [];
    const where = prefixes.length ? `WHERE ${prefixes.map(() => 'e.type LIKE ?').join(' OR ')}` : '';
    const args = prefixes.map((x) => x + '%');
    return this.db.prepare(`SELECT e.*, s.label AS session_label FROM events e
      LEFT JOIN sessions s ON s.id = e.session_id ${where} ORDER BY e.id DESC LIMIT ?`)
      .all(...args, limit).map((r) => this.shapeEvent(r));
  }

  shapeEvent(r) {
    return {
      id: r.id,
      session_id: r.session_id,
      session_label: r.session_label || null,
      type: r.type,
      payload: parse(r.payload_json, {}),
      created_at: r.created_at,
    };
  }
}

module.exports = { Store, newId, labelFor, SCHEMA_VERSION };
