'use strict';
// Lantern dashboard. Plain JS, no build step: state in one object, render()
// redraws #app, one delegated listener handles every action, and the
// WebSocket keeps state current. Every label comes from the daemon.

(() => {
  const NAV = [
    { id: 'overview', label: 'Overview' },
    { id: 'questions', label: 'Questions' },
    { id: 'artifacts', label: 'Artifacts' },
    { id: 'decisions', label: 'Decisions' },
    { id: 'plan', label: 'Plan' },
    { id: 'tests', label: 'Tests' },
    { id: 'activity', label: 'Activity' },
  ];
  const LIVE = '#4ADE80';
  const WAIT = '#F59E0B';
  const NONE = '#6B6F7A';

  const ROUTES = ['overview', 'questions', 'artifacts', 'decisions', 'plan', 'tests', 'activity'];
  const routeOf = () => {
    const h = location.hash.slice(1);
    const sq = h.match(/^artifact\/([\w-]+)\/sequence\/(.+)$/);
    if (sq) {
      let api = sq[2];
      try { api = decodeURIComponent(api); } catch { /* keep raw */ }
      return { tab: 'artifact', id: sq[1], vtab: 'view', seq: api };
    }
    const m = h.match(/^artifact\/([\w-]+)(?:\/(view|history|source|diff))?$/);
    if (m) return { tab: 'artifact', id: m[1], vtab: m[2] || 'view', seq: null };
    return { tab: ROUTES.includes(h) ? h : 'overview' };
  };
  const initialRoute = routeOf();

  const state = {
    loaded: false,
    fatal: null,
    project: null,
    sessions: [],
    open: [],
    answered: [],
    events: [],
    tab: initialRoute.tab,
    ws: 'connecting',
    wsFailures: 0,
    drafts: {},
    sending: {},
    errors: {},
    sent: [],
    editing: false,
    edit: {},
    toast: null,
  };

  const app = document.getElementById('app');
  let rendering = false;
  let dirty = false;
  let artifacts = null; // set below, once render() exists

  // ---- helpers ---------------------------------------------------------------

  const esc = (v) => String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function ago(iso) {
    if (!iso) return '';
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 45) return 'just now';
    if (s < 90) return '1 min ago';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(iso).toLocaleDateString();
  }

  const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '');

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) {
      const err = new Error((data && (data.errors ? data.errors.join('; ') : data.error)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  function sessionById(id) {
    return state.sessions.find((s) => s.id === id) || null;
  }

  function labelOf(q, answer) {
    if (answer === null || answer === undefined) return '';
    if (q.kind === 'free_text') return String(answer);
    const byId = new Map(q.options.map((o) => [o.id, o.label]));
    return Array.isArray(answer) ? answer.map((id) => byId.get(id) || id).join(', ') : byId.get(answer) || String(answer);
  }

  function whereText(q) {
    const c = q.context || {};
    const parts = [];
    if (c.artifact_path) parts.push(c.section ? `${c.artifact_path} › ${c.section}` : c.artifact_path);
    if (c.activity) parts.push(`while ${c.activity}`);
    return parts.join(' · ');
  }

  function draft(id) {
    if (!state.drafts[id]) state.drafts[id] = { choice: null, multi: [], text: '', note: '' };
    return state.drafts[id];
  }

  function ready(q, d) {
    if (q.kind === 'multi_choice') return d.multi.length > 0;
    if (q.kind === 'free_text') return d.text.trim() !== '';
    return !!d.choice;
  }

  function sortOpen() {
    state.open.sort((a, b) => (b.blocking - a.blocking) || a.created_at.localeCompare(b.created_at));
  }

  function applyAnswered(q) {
    state.open = state.open.filter((x) => x.id !== q.id);
    state.answered = [q].concat(state.answered.filter((x) => x.id !== q.id)).slice(0, 30);
    delete state.drafts[q.id];
  }

  function liveSessions() {
    return state.sessions.filter((s) => s.status !== 'ended');
  }

  const LOGO = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#FBBF24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6"/><path d="M12 3v2"/><path d="M8 7h8l1 3v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8z"/><path d="M12 12v4"/></svg>';

  function flushRender() {
    if (dirty) { dirty = false; render(); }
  }

  const A = window.LanternArtifacts({
    esc, ago, hhmm, api, render, toast, flushRender, getProject: () => state.project,
  });
  const Sc = window.LanternScreens({
    esc, ago, hhmm, api, render, toast, getState: () => state, route: routeOf,
    artifactRow: (id) => A.S.list.find((x) => x.id === id) || null,
    applyAnswered, getProject: () => state.project, setProject: (p) => { state.project = p; },
  });
  const blockingCount = () => state.open.filter((q) => q.blocking).length;

  // ---- views -----------------------------------------------------------------

  function topbar() {
    const p = state.project;
    const live = liveSessions();
    const waiting = live.some((s) => s.status === 'waiting_on_user');
    let dot = NONE;
    let text = '<b>No Claude session</b> connected';
    if (live.length === 1) {
      dot = waiting ? WAIT : LIVE;
      text = waiting ? '<b>Claude is waiting on you</b>' : '<b>Claude session live</b>';
    } else if (live.length > 1) {
      dot = waiting ? WAIT : LIVE;
      text = `<b>${live.length} Claude sessions</b> live in this project`;
    }
    const conn = state.ws === 'open' ? '' : `<span class="conn-warn">${state.wsFailures > 5 ? 'Lost connection to Lantern' : 'Reconnecting…'}</span>`;
    return `<header class="topbar">
      <div class="brand">${LOGO}<span class="logo">Lantern</span><span class="sep">/</span>
        <span class="proj">${esc(p.name)}</span><span class="path mono" title="${esc(p.folder)}">${esc(p.folder_display || p.folder)}</span></div>
      <div class="pill" role="status"><span class="dot" style="background:${dot}"></span><span>${text}</span></div>
      <div class="spacer"></div>${conn}
      ${Sc.controls(p)}
      <span class="port mono">localhost:${esc(p.port)}</span>
    </header>`;
  }

  function nav() {
    const openN = blockingCount();
    const c = Sc.counts();
    const items = NAV.map((n) => {
      const current = state.tab === n.id || (n.id === 'artifacts' && state.tab === 'artifact') ? 'page' : 'false';
      let right = '';
      if (n.id === 'questions' && openN) right = `<span class="badge warn">${openN}</span>`;
      if (n.id === 'artifacts' && A.count()) right = A.needsReview() ? `<span class="badge warn">${A.needsReview()}</span>` : `<span class="count">${A.count()}</span>`;
      if (n.id === 'decisions' && c.decisions) right = `<span class="badge warn" title="Provisional: Claude went ahead">${c.decisions}</span>`;
      if (n.id === 'plan' && c.running) right = `<span class="count">${c.running}</span>`;
      if (n.id === 'tests' && c.failing) right = `<span class="badge bad">${c.failing}</span>`;
      const attrs = `data-action="tab" data-tab="${n.id}"`;
      return `<button type="button" ${attrs} aria-current="${current}"><span>${n.label}</span>${right}</button>`;
    }).join('');
    return `<nav class="nav" aria-label="Sections">${items}
      <div class="nav-note"><b>Lantern</b>Claude asks, publishes, plans and tests here. You answer, comment, approve, and message it from the bar at the bottom.</div>
    </nav>`;
  }

  function summaryCard() {
    const p = state.project;
    if (state.editing) {
      const e = state.edit;
      const phaseOpts = ['<option value="">From the plan</option>'].concat(p.phases.map((ph) =>
        `<option value="${ph.id}" ${e.phase === ph.id ? 'selected' : ''}>${esc(ph.name)}</option>`)).join('');
      return `<div class="card summary grow-2">
        <div class="card-head"><span class="eyebrow">Project summary</span></div>
        <div class="edit-form">
          <label for="edit-summary">Summary (one sentence)</label>
          <textarea id="edit-summary" class="field" rows="2" data-bind="edit-summary" placeholder="${esc(p.derived.summary || 'What this project is, in one sentence')}">${esc(e.summary)}</textarea>
          <label for="edit-phase">Phase</label>
          <select id="edit-phase" class="field" data-bind="edit-phase">${phaseOpts}</select>
          <label for="edit-stack">Stack tags (comma-separated)</label>
          <input id="edit-stack" class="field" data-bind="edit-stack" value="${esc(e.stack)}" placeholder="Go 1.23, REST + Kafka">
          <span class="hint">Your edits win over what Lantern works out from the documents and plan. Clear a field to go back to the derived value.</span>
          <div class="actions"><button type="button" class="btn primary small" data-action="save-project">Save</button>
            <button type="button" class="btn small" data-action="cancel-edit">Cancel</button></div>
        </div>
      </div>`;
    }
    const tags = [];
    if (p.phase_name) tags.push(`<span class="tag plain">Phase: ${esc(p.phase_name)}</span>`);
    for (const s of p.stack || []) tags.push(`<span class="tag">${esc(s)}</span>`);
    const summary = p.summary
      ? `<p>${esc(p.summary)}</p>`
      : '<p class="placeholder">No summary yet. It fills in from the PRD once Claude publishes one, or you can write it now.</p>';
    return `<div class="card summary grow-2">
      <div class="card-head"><span class="eyebrow">Project summary</span>
        <button type="button" class="link-btn" data-action="edit-project">Edit</button></div>
      <h1>${esc(p.name)}</h1>${summary}
      ${tags.length ? `<div class="tags">${tags.join('')}</div>` : ''}
    </div>`;
  }

  function phaseCard() {
    const p = state.project;
    const idx = p.phases.findIndex((ph) => ph.id === p.phase);
    const anyTasks = p.phases.some((ph) => ph.total > 0);
    const rows = p.phases.map((ph, i) => {
      let cls = 'todo';
      if (idx >= 0 && i < idx) cls = 'done';
      else if (i === idx) cls = 'now';
      else if (ph.total > 0 && ph.done === ph.total) cls = 'done';
      const note = ph.total ? `${ph.done} / ${ph.total}` : '';
      return `<div class="phase ${cls}"><span class="ring"></span><span class="name">${esc(ph.name)}</span><span class="note">${note}</span></div>`;
    }).join('');
    return `<div class="card grow-1">
      <span class="eyebrow">Phase progress</span>
      <div class="phases">${rows}</div>
      ${anyTasks ? '' : '<div class="hint" style="margin-top:12px">Fills in from the plan once Claude starts tracking tasks.</div>'}
    </div>`;
  }

  function choiceControls(q, d, variant) {
    const rec = q.recommended;
    const isRec = (id) => (Array.isArray(rec) ? rec.includes(id) : rec === id);
    if (q.kind === 'free_text') {
      const ph = rec ? `Claude suggests: ${rec}` : 'Type your answer';
      return `<label class="small" for="ans-${esc(q.id)}">Your answer</label>
        <textarea id="ans-${esc(q.id)}" class="field" rows="3" data-bind="text" data-q="${esc(q.id)}" placeholder="${esc(ph)}">${esc(d.text)}</textarea>`;
    }
    const multi = q.kind === 'multi_choice';
    const role = multi ? 'checkbox' : 'radio';
    const checked = (id) => (multi ? d.multi.includes(id) : d.choice === id);
    if (variant === 'compact' || q.kind === 'yes_no') {
      const chips = q.options.map((o) => `<button type="button" class="chip" role="${role}" aria-checked="${checked(o.id)}"
        data-action="pick" data-q="${esc(q.id)}" data-opt="${esc(o.id)}" title="${esc(o.detail || '')}">${esc(o.label)}${isRec(o.id) ? ' (Claude’s pick)' : ''}</button>`).join('');
      return `<div class="chips" role="${multi ? 'group' : 'radiogroup'}" aria-label="Answer">${chips}</div>`;
    }
    const opts = q.options.map((o) => `<button type="button" class="opt" role="${role}" aria-checked="${checked(o.id)}"
        data-action="pick" data-q="${esc(q.id)}" data-opt="${esc(o.id)}">
        <span class="opt-label">${esc(o.label)}${isRec(o.id) ? '<span class="pick">CLAUDE’S PICK</span>' : ''}</span>
        ${o.detail ? `<span class="opt-detail">${esc(o.detail)}</span>` : ''}
      </button>`).join('');
    return `<div class="opts" role="${multi ? 'group' : 'radiogroup'}" aria-label="Options">${opts}</div>
      ${multi ? '<span class="hint">Pick all that apply.</span>' : ''}`;
  }

  function questionCard(q, variant = 'full') {
    const d = draft(q.id);
    const s = sessionById(q.session_id);
    const who = q.session_label || (s && s.label) || 'Claude';
    const where = whereText(q);
    const sending = !!state.sending[q.id];
    const canSend = ready(q, d) && !sending;
    const meta = variant === 'full'
      ? `<span class="flag">BLOCKING</span><span>Asked ${ago(q.created_at)} · ${esc(who)}${where ? ' · ' + esc(where) : ''}</span>`
      : `<span class="who">${esc(who)}</span>${where ? `<span>${esc(where)}</span>` : ''}<span>· ${ago(q.created_at)}</span>`;
    const deadline = q.deadline_at ? `<span class="hint">If you don't answer by ${hhmm(q.deadline_at)}, ${q.on_timeout === 'skip' ? 'Claude skips this question' : 'Claude goes ahead with its pick'}.</span>` : '';
    const showForm = variant === 'full' || q.kind === 'free_text' || ready(q, d);
    const form = showForm ? `
      <label class="small" for="note-${esc(q.id)}">Add context (optional)</label>
      <input id="note-${esc(q.id)}" class="field" type="text" data-bind="note" data-q="${esc(q.id)}" value="${esc(d.note)}" placeholder="Anything Claude should know: a constraint, a preference, a reason">
      <div class="actions">
        <button type="button" class="btn primary" data-action="send" data-q="${esc(q.id)}" ${canSend ? '' : 'disabled'}>${sending ? 'Sending…' : 'Send answer to Claude'}</button>
        <button type="button" class="btn" data-action="decide" data-q="${esc(q.id)}" ${sending ? 'disabled' : ''}>Let Claude decide</button>
        ${deadline}
      </div>` : `<div class="actions"><button type="button" class="btn small" data-action="decide" data-q="${esc(q.id)}" ${sending ? 'disabled' : ''}>Let Claude decide</button></div>`;
    return `<article class="q ${variant === 'compact' ? 'compact' : ''}" aria-label="Question from ${esc(who)}">
      <div class="q-meta">${meta}</div>
      <h3>${esc(q.title)}</h3>
      ${q.body ? `<p class="q-body">${esc(q.body)}</p>` : ''}
      ${choiceControls(q, d, variant)}
      ${form}
      ${state.errors[q.id] ? `<div class="q-error" role="alert">${esc(state.errors[q.id])}</div>` : ''}
    </article>`;
  }

  function sentBanners() {
    return state.sent.map((b) => `<div class="sent" role="status">${b.html}</div>`).join('');
  }

  function activityFeed(limit) {
    if (!state.events.length) return '<div class="empty">Nothing yet. Questions, answers and sessions joining show up here as they happen.</div>';
    const multi = state.sessions.length > 1;
    return `<div class="feed">${state.events.slice(0, limit).map((e) => `<div class="ev">
      <span class="t">${hhmm(e.created_at)}</span>
      <span class="txt">${multi && e.session_label ? `<span class="ses">${esc(e.session_label)} · </span>` : ''}${esc(e.payload.text || e.type)}</span>
    </div>`).join('')}</div>`;
  }

  function overview() {
    const blocking = state.open.filter((q) => q.blocking);
    const waitingSessions = new Set(blocking.map((q) => q.session_id)).size;
    let sub = 'Nothing needs you right now. Claude’s questions appear here the moment it asks.';
    if (blocking.length === 1) sub = 'A Claude session is waiting on this one.';
    else if (blocking.length > 1) sub = `${waitingSessions > 1 ? `${waitingSessions} sessions are` : 'Claude is'} waiting on these, oldest first.`;
    return `
      <section class="row">${summaryCard()}${phaseCard()}</section>
      <section aria-labelledby="needs" class="stack">
        <div class="section-head"><h2 id="needs">Needs your answer</h2><span class="sub">${sub}</span></div>
        ${sentBanners()}
        ${blocking.map((q) => questionCard(q, 'full')).join('')}
      </section>
      <section class="row">
        <div class="card grow-3"><h2>Artifacts</h2>${A.overviewCard()}</div>
        <div class="card grow-2s"><h2>Live activity</h2>${activityFeed(8)}</div>
      </section>`;
  }

  function answeredRow(q) {
    let answer = labelOf(q, q.answer);
    if (q.status === 'timed_out') answer = q.on_timeout === 'skip' ? 'Skipped (no answer in time)' : `No answer in time → ${answer}`;
    else if (q.decided_by === 'claude') answer = `Claude decides: ${answer || 'its pick'}`;
    if (answer.length > 80) answer = answer.slice(0, 77) + '…';
    return `<div class="a-row"><span class="a-title">${esc(q.title)}${q.note ? `<span class="sub"> · “${esc(q.note)}”</span>` : ''}</span>
      <span class="a-answer">${esc(answer)}</span>
      <span class="a-meta">${esc(q.session_label || '')} · ${hhmm(q.answered_at)}</span></div>`;
  }

  function questionsPage() {
    const blocking = state.open.filter((q) => q.blocking);
    const groups = [];
    for (const q of blocking) {
      let g = groups.find((x) => x.session_id === q.session_id);
      if (!g) { g = { session_id: q.session_id, items: [] }; groups.push(g); }
      g.items.push(q);
    }
    const groupHtml = groups.map((g) => {
      const s = sessionById(g.session_id);
      const label = (s && s.label) || g.items[0].session_label || 'Claude';
      const extra = [s && s.terminal ? `terminal ${s.terminal}` : '', s && s.status === 'ended' ? 'session ended' : ''].filter(Boolean).join(' · ');
      return `<div class="group-head"><b>${esc(label)}</b>${extra ? `<span>${esc(extra)}</span>` : ''}</div>
        ${g.items.map((q) => questionCard(q, 'compact')).join('')}`;
    }).join('');
    return `
      <div class="page-head"><h1>Questions</h1>
        <span class="sub">From all Claude sessions in this folder · ${blocking.length} blocking</span></div>
      <section class="stack">
        <h2 style="margin:0;font-size:15px;color:var(--amber-ink)">Blocking: a session is waiting on you</h2>
        ${sentBanners()}
        ${groupHtml || '<div class="empty">No session is waiting on you.</div>'}
      </section>
      ${Sc.assumedSection(state.open, labelOf)}
      <section class="stack" style="gap:6px">
        <h2 style="margin:0;font-size:15px;color:var(--text-2)">Answered recently</h2>
        <div class="answered">${state.answered.length ? state.answered.map(answeredRow).join('') : '<div class="empty">Nothing answered yet.</div>'}</div>
      </section>`;
  }

  function view() {
    if (state.fatal) {
      return `<div class="main"><div class="card"><h2>Lantern can't load this dashboard</h2><p class="empty">${esc(state.fatal)}</p></div></div>`;
    }
    if (!state.loaded) return '<div class="main"><div class="empty">Loading…</div></div>';
    const pages = {
      questions: questionsPage, artifacts: A.listPage, artifact: A.viewerPage, decisions: Sc.decisionsPage, plan: Sc.planPage, tests: Sc.testsPage, activity: Sc.activityPage,
    };
    const page = (pages[state.tab] || overview)();
    return `<div class="app">${topbar()}<div class="body">${nav()}<main class="main" id="main">${page}</main></div>${Sc.commandBar()}</div>
      ${state.toast ? `<div class="toast" role="status">${esc(state.toast)}</div>` : ''}`;
  }

  function render() {
    // Don't wipe a text selection the user is making in a document.
    if (A.holdRender()) { dirty = true; return; }
    dirty = false;
    const active = document.activeElement;
    const keep = active && active.id ? { id: active.id, start: active.selectionStart, end: active.selectionEnd } : null;
    app.innerHTML = view();
    A.highlight();
    if (keep) {
      const el = document.getElementById(keep.id);
      if (el) {
        el.focus();
        try { if (keep.start !== null && keep.start !== undefined) el.setSelectionRange(keep.start, keep.end); } catch { /* not a text field */ }
      }
    }
    if (state.project) {
      const n = blockingCount();
      document.title = `${n ? `(${n}) ` : ''}Lantern · ${state.project.name}`;
    }
  }

  // ---- actions ---------------------------------------------------------------

  function toast(msg) {
    state.toast = msg;
    render();
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { state.toast = null; render(); }, 4000);
  }

  async function submit(id, decide) {
    const q = state.open.find((x) => x.id === id);
    if (!q || state.sending[id]) return;
    const d = draft(id);
    let body;
    if (decide) body = { let_claude_decide: true, note: d.note };
    else {
      const answer = q.kind === 'multi_choice' ? d.multi : q.kind === 'free_text' ? d.text : d.choice;
      body = { answer, note: d.note };
    }
    state.sending[id] = true;
    delete state.errors[id];
    render();
    try {
      const r = await api('POST', `/api/questions/${encodeURIComponent(id)}/answer`, body);
      const done = r.question;
      applyAnswered(done);
      const label = labelOf(done, done.answer);
      const who = done.session_label || 'Claude';
      const html = done.decided_by === 'claude'
        ? `Sent to ${esc(who)}: <b>let Claude decide</b>${label ? ` (it will go with ${esc(label)})` : ''}.`
        : `Sent to ${esc(who)}: <b>${esc(label)}</b>${done.note ? ` with your note` : ''}. Claude carries on from here.`;
      const banner = { html, until: Date.now() + 8000 };
      state.sent.push(banner);
      setTimeout(() => { state.sent = state.sent.filter((b) => b !== banner); render(); }, 8000);
    } catch (err) {
      if (err.status === 409 && err.body && err.body.question) {
        applyAnswered(err.body.question);
        toast('That question was already closed.');
      } else state.errors[id] = err.message;
    } finally {
      delete state.sending[id];
      render();
    }
  }

  function startEdit() {
    const p = state.project;
    const o = p.overrides || {};
    state.edit = {
      summary: o.summary || p.summary || '',
      phase: o.phase || '',
      stack: (o.stack || p.stack || []).join(', '),
    };
    state.editing = true;
    render();
    const el = document.getElementById('edit-summary');
    if (el) el.focus();
  }

  async function saveProject() {
    const e = state.edit;
    const p = state.project;
    const stack = e.stack.split(',').map((s) => s.trim()).filter(Boolean);
    const patch = {
      summary: e.summary.trim() && e.summary.trim() !== (p.derived.summary || '') ? e.summary.trim() : null,
      phase: e.phase || null,
      stack: stack.length ? stack : null,
    };
    try {
      state.project = await api('PATCH', '/api/project', patch);
      state.editing = false;
      render();
    } catch (err) {
      toast(`Couldn't save: ${err.message}`);
    }
  }

  app.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-action]');
    if (!el || el.disabled) return;
    const a = el.dataset.action;
    if (a === 'open-artifact') return; // a plain link: the hash change opens it
    if (A.onClick(a, el)) return;
    if (Sc.onClick(a, el)) return;
    if (a === 'tab') {
      state.tab = el.dataset.tab;
      history.replaceState(null, '', `#${state.tab}`);
      Sc.enter(state.tab);
      render();
      window.scrollTo(0, 0);
    } else if (a === 'pick') {
      const q = state.open.find((x) => x.id === el.dataset.q);
      if (!q) return;
      const d = draft(q.id);
      const opt = el.dataset.opt;
      if (q.kind === 'multi_choice') d.multi = d.multi.includes(opt) ? d.multi.filter((x) => x !== opt) : d.multi.concat(opt);
      else d.choice = opt;
      render();
    } else if (a === 'send') submit(el.dataset.q, false);
    else if (a === 'decide') submit(el.dataset.q, true);
    else if (a === 'edit-project') startEdit();
    else if (a === 'cancel-edit') { state.editing = false; render(); }
    else if (a === 'save-project') saveProject();
  });

  app.addEventListener('input', (ev) => {
    const el = ev.target;
    const bind = el.dataset && el.dataset.bind;
    if (!bind) return;
    if (A.onInput(el) || Sc.onInput(el)) return;
    if (bind === 'note' || bind === 'text') {
      const d = draft(el.dataset.q);
      const wasReady = (() => { const q = state.open.find((x) => x.id === el.dataset.q); return q ? ready(q, d) : false; })();
      d[bind] = el.value;
      const q = state.open.find((x) => x.id === el.dataset.q);
      if (q && ready(q, d) !== wasReady) render(); // enable/disable Send
    } else if (bind === 'edit-summary') state.edit.summary = el.value;
    else if (bind === 'edit-stack') state.edit.stack = el.value;
  });

  app.addEventListener('change', (ev) => {
    if (A.onChange(ev.target) || Sc.onChange(ev.target)) return;
    if (ev.target.dataset && ev.target.dataset.bind === 'edit-phase') state.edit.phase = ev.target.value;
  });

  app.addEventListener('keydown', (ev) => {
    const el = ev.target;
    if (Sc.onKey(ev)) return;
    if (ev.key === 'Enter' && ev.target.dataset && ev.target.dataset.action === 'seq-step') { ev.preventDefault(); A.onClick('seq-step', ev.target); return; }
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && el.dataset && el.dataset.bind === 'comment-text') {
      ev.preventDefault();
      A.onClick('save-comment', el);
      return;
    }
    if (ev.key === 'Enter' && el.dataset && el.dataset.bind === 'note' && !ev.shiftKey) {
      const q = state.open.find((x) => x.id === el.dataset.q);
      if (q && ready(q, draft(q.id))) { ev.preventDefault(); submit(q.id, false); }
    }
  });

  // ---- data + live updates -----------------------------------------------------

  async function load() {
    try {
      const b = await api('GET', '/api/bootstrap');
      state.project = b.project;
      state.sessions = b.sessions;
      state.open = b.questions.open;
      state.answered = b.questions.answered;
      state.events = b.events;
      A.setList(b.artifacts);
      Sc.setBootstrap(b);
      sortOpen();
      state.loaded = true;
      state.fatal = null;
    } catch (err) {
      if (err.status === 401) state.fatal = 'This browser has no Lantern token for this port. Run `lantern open` in the project folder and use the link it prints.';
      else if (!state.loaded) state.fatal = err.message;
    }
    render();
    if (state.loaded) route(true);
  }

  // The address bar decides the screen: #overview, #questions, #artifacts, #artifact/<id>.
  function route(first) {
    const r = routeOf();
    state.tab = r.tab;
    if (r.tab === 'artifact') {
      if (!first || A.viewerId !== r.id || A.viewerSeq !== r.seq) A.open(r.id, r.vtab, r.seq);
    } else if (!first) {
      Sc.enter(r.tab);
      render();
      window.scrollTo(0, 0);
    }
  }

  function onEvent(msg) {
    if (/^(artifact|comment|comments|message)\./.test(msg.type)) {
      if (A.onEvent(msg)) render();
      return;
    }
    if (Sc.onEvent(msg)) { render(); return; }
    const d = msg.data;
    switch (msg.type) {
      case 'message.queued': return;
      case 'question.created':
        if (!state.open.some((q) => q.id === d.id)) state.open.push(d);
        sortOpen();
        break;
      case 'question.answered':
        applyAnswered(d);
        break;
      case 'session.status': {
        const i = state.sessions.findIndex((s) => s.id === d.id);
        if (i >= 0) state.sessions[i] = d; else state.sessions.push(d);
        break;
      }
      case 'activity.logged':
        if (!state.events.some((e) => e.id === d.id)) state.events.unshift(d);
        state.events = state.events.slice(0, 100);
        break;
      case 'project.updated':
        state.project = d;
        break;
      default:
        return;
    }
    render();
  }

  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => {
      const recovering = state.ws !== 'open' && state.wsFailures > 0;
      state.ws = 'open';
      state.wsFailures = 0;
      if (recovering) load(); else render();
    };
    ws.onmessage = (e) => {
      try { onEvent(JSON.parse(e.data)); } catch { /* ignore bad frame */ }
    };
    ws.onclose = () => {
      state.ws = 'closed';
      state.wsFailures += 1;
      render();
      setTimeout(connect, Math.min(500 * state.wsFailures, 5000));
    };
  }

  // Keep "2 min ago" labels fresh.
  setInterval(() => { if (state.loaded) render(); }, 30000);

  A.initSelection();
  window.addEventListener('hashchange', () => route(false));
  load().then(connect);
})();
