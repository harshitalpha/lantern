'use strict';
// Artifacts and the review loop: publish, versions, diffs, comments (saved as
// pending, sent as one batch), approve, restore, and the inbox that carries
// all of it back to Claude. Owned by the daemon; every method may throw an
// error with `.status` that the HTTP layer turns into a response.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizePublish, extFor, diffBodies, describeDiff } = require('./artifacts');
const { render } = require('./markdown');
const { Revisions } = require('./revisions');
const { Templates } = require('./templates');
const { ValidationError } = require('./questions');

const ANCHOR_TYPES = ['quote', 'step', 'frame'];
const MAX_COMMENT = 4000;

class ServiceError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const formatOf = (artifactPath) => (/\.html?$/i.test(artifactPath) ? 'html' : 'markdown');
const extOf = (artifactPath) => extFor(formatOf(artifactPath));
const short = (s, n = 90) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

class ArtifactService {
  constructor(daemon) {
    this.d = daemon;
    this.revisions = new Revisions(daemon.paths.revisions);
    this.templates = new Templates(daemon.paths.templates);
  }

  get store() { return this.d.store; }

  // ---- views -----------------------------------------------------------------

  row(a) {
    const v = a.current_version ? this.store.getVersion(a.id, a.current_version) : null;
    const header = (v && v.header) || {};
    return {
      ...a,
      format: formatOf(a.path),
      summary: header.summary || null,
      needs_input: header.needs_input || [],
      pending_comments: this.store.pendingCounts()[a.id] || 0,
      published_at: v ? v.created_at : null,
    };
  }

  list() {
    const counts = this.store.pendingCounts();
    return this.store.listArtifacts().map((a) => ({ ...this.row(a), pending_comments: counts[a.id] || 0 }));
  }

  need(id) {
    const a = this.store.getArtifact(id);
    if (!a) throw new ServiceError(404, `no artifact ${id}`);
    return a;
  }

  bodyOf(a, v) {
    return this.revisions.read(v.revision_ref, a.id, extOf(a.path));
  }

  get(id, versionParam) {
    const a = this.need(id);
    const n = versionParam === undefined || versionParam === null || versionParam === '' ? a.current_version : Number(versionParam);
    const v = Number.isInteger(n) ? this.store.getVersion(id, n) : null;
    if (!v) throw new ServiceError(404, `artifact ${a.path} has no version ${versionParam}`);
    const body = this.bodyOf(a, v);
    const format = formatOf(a.path);
    const delivered = this.store.deliveredCommentIds(id);
    return {
      artifact: this.row(a),
      version: { ...v, approved: a.approved_version === v.version, is_current: v.version === a.current_version },
      format,
      body,
      rendered: format === 'markdown' && body !== null ? render(body) : null,
      data: v.data || null,
      frame_url: format === 'html' ? `/artifacts/${encodeURIComponent(id)}/frame?version=${v.version}` : null,
      comments: this.store.listComments(id).map((c) => ({ ...c, delivered: delivered.has(c.id) })),
    };
  }

  // The raw page for the sandboxed frame.
  frame(id, versionParam) {
    const r = this.get(id, versionParam);
    if (r.format !== 'html') throw new ServiceError(400, 'only html artifacts have a frame');
    return r.body || '';
  }

  versions(id) {
    const a = this.need(id);
    return {
      artifact: this.row(a),
      versions: this.store.listVersions(id).map((v) => ({
        version: v.version,
        created_at: v.created_at,
        session_label: v.session_label,
        summary: v.summary,
        changes: (v.header && v.header.changes) || [],
        approved: a.approved_version === v.version,
        is_current: a.current_version === v.version,
        restored_from: v.restored_from,
      })),
    };
  }

  diff(id, from, to) {
    const a = this.need(id);
    const hi = to === undefined || to === null || to === '' ? a.current_version : Number(to);
    const lo = from === undefined || from === null || from === '' ? hi - 1 : Number(from);
    const vf = this.store.getVersion(id, lo);
    const vt = this.store.getVersion(id, hi);
    if (!vf || !vt) throw new ServiceError(404, `artifact ${a.path} has no version ${!vf ? lo : hi}`);
    const d = diffBodies(this.bodyOf(a, vf) || '', this.bodyOf(a, vt) || '', formatOf(a.path));
    return { artifact_id: id, from: lo, to: hi, ...d, description: describeDiff(d) };
  }

  // ---- publish ---------------------------------------------------------------

  safeAbsolute(rel) {
    const root = fs.realpathSync(this.d.root);
    const abs = path.resolve(root, rel);
    // Resolve symlinks of the deepest existing ancestor so docs/ can't point outside the project.
    let probe = path.dirname(abs);
    while (!fs.existsSync(probe)) probe = path.dirname(probe);
    const real = fs.realpathSync(probe);
    if (real !== root && !real.startsWith(root + path.sep)) throw new ValidationError([`path ${rel} resolves outside the project folder`]);
    return abs;
  }

  publishNormalized(n, session, { restored_from = null, session_id } = {}) {
    const abs = this.safeAbsolute(n.path);
    const ext = extFor(n.body_format);
    let artifact = this.store.artifactByPath(n.path);
    const version = (artifact ? artifact.current_version : 0) + 1;
    const id = artifact ? artifact.id : this.store.createArtifact({
      path: n.path, kind: n.kind, category: n.category, title: n.title, template: n.template, session_id: session ? session.id : null,
    }).id;
    const ref = this.revisions.save(id, version, ext, n.body);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, n.body);
    const prev = artifact ? this.store.getVersion(id, artifact.current_version) : null;
    this.store.addVersion({
      artifact_id: id,
      version,
      header: n.header,
      reading_guide: n.reading_guide,
      data: n.data || null,
      body_hash: crypto.createHash('sha256').update(n.body).digest('hex'),
      revision_ref: ref,
      restored_from,
      session_id: session_id !== undefined ? session_id : session ? session.id : null,
      summary: n.header.summary,
    });
    const status = artifact && artifact.approved_version ? 'draft' : 'needs_review';
    const updated = this.store.updateArtifact(id, {
      kind: n.kind,
      category: n.category,
      title: n.title,
      template: n.template || null,
      current_version: version,
      status,
      updated_at: new Date().toISOString(),
      // The publishing session owns the review loop; a restore keeps the original owner.
      ...(session && restored_from === null ? { session_id: session.id } : {}),
    });
    const row = this.row(updated);
    const who = session ? session.label : 'You';
    this.d.logActivity('artifact.published', session ? session.id : null, {
      artifact_id: id,
      version,
      text: restored_from ? `${who} restored ${n.path} to v${restored_from} as v${version}` : `${who} published ${n.path} v${version}: ${n.header.summary}`,
    });
    this.d.broadcast('artifact.published', row);
    if (n.kind === 'prd') this.d.broadcast('project.updated', this.d.projectView());

    let changes = [];
    if (prev) {
      const before = this.bodyOf(artifact, prev);
      if (before !== null) changes = describeDiff(diffBodies(before, n.body, n.body_format));
    }
    return {
      artifact_id: id,
      path: n.path,
      version,
      status,
      viewer_url: `${this.d.url()}#artifact/${id}`,
      changes_since_previous_version: prev ? changes : 'first version',
    };
  }

  // ---- comments --------------------------------------------------------------

  normalizeAnchor(anchor) {
    if (!anchor || typeof anchor !== 'object' || !ANCHOR_TYPES.includes(anchor.type)) {
      throw new ServiceError(400, `anchor must be {type: ${ANCHOR_TYPES.join(' | ')}, ...}`);
    }
    if (anchor.type === 'quote') {
      if (!isStr(anchor.text)) throw new ServiceError(400, 'a quote anchor needs the selected text');
      return { type: 'quote', text: anchor.text.slice(0, 1000), before: String(anchor.before || '').slice(-60), after: String(anchor.after || '').slice(0, 60) };
    }
    if (anchor.type === 'step') {
      if (!isStr(anchor.api) || !Number.isInteger(anchor.step)) throw new ServiceError(400, 'a step anchor needs {api, step}');
      return { type: 'step', api: anchor.api, step: anchor.step, label: String(anchor.label || '').slice(0, 200) };
    }
    return { type: 'frame' };
  }

  addComment(artifactId, input) {
    const a = this.need(artifactId);
    if (!isStr(input.body)) throw new ServiceError(400, 'write a comment first');
    if (input.body.length > MAX_COMMENT) throw new ServiceError(400, `a comment can be ${MAX_COMMENT} characters at most`);
    const anchor = this.normalizeAnchor(input.anchor);
    const version = input.version === undefined || input.version === null ? a.current_version : Number(input.version);
    if (!this.store.getVersion(artifactId, version)) throw new ServiceError(404, `no version ${input.version}`);
    const page = isStr(input.page) ? String(input.page) : artifactId;
    if (page !== artifactId && !page.startsWith(artifactId + '/')) throw new ServiceError(400, 'page does not belong to this artifact');
    const c = this.store.addComment({ artifact_id: artifactId, version, page, anchor, body: input.body.trim(), author: 'user' });
    this.d.broadcast('comment.created', c);
    this.d.broadcast('artifact.updated', this.row(this.store.getArtifact(artifactId)));
    return c;
  }

  // Which session should get something about this artifact? The one that
  // published it; if that one is gone, the most recently active live one.
  routeFor(artifact) {
    const owner = artifact.session_id ? this.store.getSession(artifact.session_id) : null;
    if (owner && owner.status !== 'ended') return owner.id;
    const live = this.store.liveSessions().sort((x, y) => String(y.last_seen_at).localeCompare(String(x.last_seen_at)));
    return live.length ? live[0].id : artifact.session_id || null;
  }

  queue(artifact, { channel, kind, body, payload }) {
    const target = this.routeFor(artifact);
    const m = this.store.queueMessage({ target_session_id: target, channel, kind, body, artifact_id: artifact.id, payload });
    this.d.broadcast('message.queued', m);
    this.d.notifyInbox();
    return m;
  }

  sendPage(page) {
    const artifactId = String(page).split('/')[0];
    const a = this.need(artifactId);
    const pending = this.store.pendingOnPage(page);
    if (!pending.length) throw new ServiceError(409, 'There are no pending comments on this page to send.');
    const lines = pending.map((c, i) => {
      const where = c.anchor && c.anchor.type === 'quote' ? `On “${short(c.anchor.text)}”`
        : c.anchor && c.anchor.type === 'step' ? `On step ${c.anchor.step + 1} of ${c.anchor.api}${c.anchor.label ? ` (“${short(c.anchor.label, 60)}”)` : ''}`
          : 'On the whole page';
      return `${i + 1}. [comment ${c.id}] ${where}: ${c.body}`;
    });
    const body = [
      `[lantern inbox] Comment batch on ${a.path} (v${pending[0].version}): ${pending.length} comment${pending.length > 1 ? 's' : ''} from the user.`,
      'Address every comment, call reply_comment on each (resolve: true once fixed), then republish once.',
      ...lines,
    ].join('\n');
    const m = this.queue(a, {
      channel: 'comment',
      kind: 'comment_batch',
      body,
      payload: { page, comments: pending.map((c) => ({ comment_id: c.id, version: c.version, anchor: c.anchor, body: c.body })) },
    });
    const sent = pending.map((c) => this.store.setCommentStatus(c.id, 'sent'));
    const updated = this.store.updateArtifact(a.id, { status: 'sent_to_claude' });
    const target = m.target_session_id ? this.store.getSession(m.target_session_id) : null;
    this.d.logActivity('comment.sent', m.target_session_id, {
      artifact_id: a.id,
      text: `You sent ${pending.length} comment${pending.length > 1 ? 's' : ''} on ${a.path} to ${target ? target.label : 'Claude'}`,
    });
    this.d.broadcast('comments.updated', { artifact_id: a.id, comments: sent });
    this.d.broadcast('artifact.updated', this.row(updated));
    return { sent: sent.length, message_id: m.id, artifact: this.row(updated), comments: sent };
  }

  // ---- approve / restore -----------------------------------------------------

  approve(id, input = {}) {
    const a = this.need(id);
    const version = input.version === undefined || input.version === null ? a.current_version : Number(input.version);
    if (version !== a.current_version) throw new ServiceError(409, `v${version} is no longer the latest version (v${a.current_version}); open the latest one to approve it`);
    if (a.approved_version === version) return { artifact: this.row(a), already: true };
    const updated = this.store.updateArtifact(id, { approved_version: version, status: 'approved' });
    this.queue(a, {
      channel: 'approval',
      kind: 'approval',
      body: `[lantern inbox] The user approved ${a.path} v${version}. Do not edit that version; any further change starts a new draft.`,
      payload: { version },
    });
    this.d.logActivity('artifact.approved', a.session_id, { artifact_id: id, version, text: `You approved ${a.path} v${version}` });
    this.d.broadcast('artifact.updated', this.row(updated));
    if (a.kind === 'prd') this.d.broadcast('project.updated', this.d.projectView());
    return { artifact: this.row(updated) };
  }

  restore(id, input = {}) {
    const a = this.need(id);
    const to = Number(input.version);
    const target = Number.isInteger(to) ? this.store.getVersion(id, to) : null;
    if (!target) throw new ServiceError(404, `artifact ${a.path} has no version ${input.version}`);
    if (to === a.current_version) throw new ServiceError(400, `v${to} is already the current version`);
    const reason = isStr(input.reason) ? input.reason.trim().slice(0, 1000) : '';
    const body = this.bodyOf(a, target);
    if (body === null) throw new ServiceError(410, `the stored copy of v${to} is missing from .lantern/revisions/`);
    const previous = a.current_version;
    const format = formatOf(a.path);

    // What is being undone: each newer version's own change list, plus the section diff.
    const undone = [];
    for (let k = to + 1; k <= previous; k++) {
      const v = this.store.getVersion(id, k);
      const changes = (v && v.header && v.header.changes) || [];
      undone.push(...(changes.length ? changes.map((c) => `v${k}: ${c}`) : [`v${k}: ${(v && v.summary) || 'changes not described'}`]));
    }
    const currentBody = this.bodyOf(a, this.store.getVersion(id, previous)) || '';
    const sectionDiff = describeDiff(diffBodies(body, currentBody, format));

    const header = { ...target.header, changes: [`Restored from v${to}${reason ? `: ${reason}` : ''}`] };
    const result = this.publishNormalized({
      path: a.path, kind: a.kind, category: a.category, title: a.title,
      header, reading_guide: target.reading_guide, body, body_format: format,
      template: a.template || null, data: target.data || null,
    }, null, { restored_from: to, session_id: null });

    const range = to + 1 === previous ? `v${previous}` : `v${to + 1}–v${previous}`;
    // Code files any session wrote while the undone versions were current.
    const since = (this.store.getVersion(id, to + 1) || {}).created_at || new Date(0).toISOString();
    const files = this.d.work.touchedSince(since);
    const fileLines = files.slice(0, 25).map((f) => `${f.path}${f.n > 1 ? ` (${f.n} edits)` : ''}${f.session_label ? `, ${f.session_label}` : ''}`);
    const taskTitle = `Revert code written for ${a.path} ${range} (restored to v${to})${files.length ? `: ${files.length} file${files.length > 1 ? 's' : ''}` : ''}`;
    const message = [
      `[lantern inbox] Rollback: the user restored ${a.path} to v${to}; it is now published as v${result.version}.`,
      reason ? `Their reason: ${reason}` : 'They gave no reason.',
      `Do not reintroduce these changes (made in ${range}):`,
      ...undone.map((u) => `- ${u}`),
      ...(sectionDiff.length ? ['The document differed in these places:', ...sectionDiff.map((s) => `- ${s}`)] : []),
      files.length
        ? `Task: revert the code written for ${range}. These files were changed while those versions were current:\n${fileLines.map((l) => `- ${l}`).join('\n')}`
        : `Task: revert any code you wrote for ${range} of this document. No file edits were recorded while those versions were current, so check your own work.`,
      `It is on the Plan board as "${taskTitle}".`,
    ].join('\n');
    const fresh = this.store.getArtifact(id);
    this.queue(fresh, { channel: 'rollback', kind: 'rollback', body: message, payload: { restored_to: to, previous, version: result.version, reason, undone, files: files.map((f) => f.path) } });

    const owner = this.routeFor(fresh);
    this.store.addProgressItem({ phase: 'build', title: taskTitle, status: 'todo', session_id: owner, artifact_id: id });
    this.d.broadcast('progress.updated', this.d.work.plan());
    return { ...result, restored_from: to, artifact: this.row(fresh) };
  }

  // ---- what Claude calls ------------------------------------------------------

  inbox(session) {
    const msgs = this.store.queuedFor(session.id);
    const delivered = new Set(this.store.markDelivered(msgs.map((m) => m.id), session.id));
    const out = [];
    for (const m of msgs) {
      if (!delivered.has(m.id)) continue;
      out.push({
        id: m.id,
        channel: m.channel,
        kind: m.kind,
        body: m.body,
        artifact_id: m.artifact_id,
        ...(m.payload && m.payload.comments ? { comments: m.payload.comments } : {}),
        sent_at: m.created_at,
      });
      this.d.broadcast('message.delivered', { ...m, status: 'delivered' });
      this.d.logActivity('message.delivered', session.id, { message_id: m.id, text: `${session.label} received: ${m.kind === 'comment_batch' ? 'your comment batch' : m.kind || 'a message'}` });
    }
    return out;
  }

  feedback(input) {
    const a = isStr(input.artifact_id) ? this.store.getArtifact(input.artifact_id)
      : isStr(input.path) ? this.store.artifactByPath(input.path) : null;
    if (!a) throw new ServiceError(404, 'unknown artifact; pass artifact_id (from publish_artifact) or path');
    return {
      artifact_id: a.id,
      path: a.path,
      status: a.status,
      current_version: a.current_version,
      approved_version: a.approved_version,
      approved: a.approved_version === a.current_version,
      comments: this.store.listComments(a.id).map((c) => ({
        comment_id: c.id, version: c.version, anchor: c.anchor, body: c.body, author: c.author,
        parent_id: c.parent_id, status: c.status, page: c.page,
      })),
    };
  }

  reply(session, input) {
    const c = isStr(input.comment_id) ? this.store.getComment(input.comment_id) : null;
    if (!c) throw new ServiceError(404, `no comment ${input.comment_id}`);
    if (!isStr(input.body)) throw new ServiceError(400, 'body is required');
    const root = c.parent_id ? this.store.getComment(c.parent_id) || c : c;
    const reply = this.store.addComment({
      artifact_id: c.artifact_id, version: c.version, page: c.page, anchor: null, body: input.body.trim(),
      author: 'claude', parent_id: root.id, status: 'sent',
    });
    let resolved = null;
    if (input.resolve === true) resolved = this.store.setCommentStatus(root.id, 'resolved');
    this.d.broadcast('comment.created', reply);
    if (resolved) this.d.broadcast('comment.updated', resolved);
    const a = this.store.getArtifact(c.artifact_id);
    this.d.logActivity('comment.replied', session ? session.id : null, {
      artifact_id: c.artifact_id,
      text: `${session ? session.label : 'Claude'} replied on ${a.path}${resolved ? ' and resolved the thread' : ''}`,
    });
    return { ok: true, comment_id: reply.id, resolved: !!resolved };
  }
}

module.exports = { ArtifactService, ServiceError };
