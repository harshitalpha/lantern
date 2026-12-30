'use strict';
// Lantern dashboard, v2-v4: Decisions, Plan, Tests and Activity screens, the
// "went ahead with…" questions, the command bar (text + voice) and the Pause /
// Listen controls. Loaded before app.js; app.js hands it the shared helpers.
// Every label here comes from the daemon.

window.LanternScreens = function create(ctx) {
  const { esc, ago, hhmm, api, render, toast, getState } = ctx;

  const S = {
    decisions: [],
    selDecision: null,
    progress: { phases: [], sessions: [], current_phase: null },
    tests: null,
    activity: { filter: 'all', events: null, loading: false },
    change: {}, // question id -> picked answer while changing a "went ahead" choice
    cmd: { target: 'auto', text: '', voice: false, busy: false, listening: false, note: null, error: null },
  };

  const DEC_STATUS = {
    provisional: ['Provisional', 'st-amber'],
    accepted: ['Accepted', 'st-green'],
    superseded: ['Superseded', 'st-gray'],
  };

  function setBootstrap(b) {
    S.decisions = b.decisions || [];
    S.progress = b.progress || S.progress;
    S.tests = b.tests || null;
  }

  // ---- Decisions ---------------------------------------------------------------

  function decisionsPage() {
    const list = S.decisions;
    if (!list.length) {
      return `<div class="page-head"><h1>Decisions</h1><span class="sub">Architecture decision records</span></div>
        <div class="card"><div class="empty">No decisions yet. When you settle a question or Claude records a choice, it becomes an ADR here with its context, the options considered and the consequences.</div></div>`;
    }
    const sel = list.find((d) => d.id === S.selDecision) || list[0];
    const rows = list.map((d) => {
      const [label, cls] = DEC_STATUS[d.status] || [d.status, 'st-gray'];
      return `<button type="button" class="dec-row ${d.id === sel.id ? 'sel' : ''}" data-action="pick-decision" data-id="${esc(d.id)}" aria-pressed="${d.id === sel.id}">
        <span class="dec-no mono">${esc(d.adr)}</span><span class="dec-title">${esc(d.title)}</span><span class="status ${cls}">${label}</span></button>`;
    }).join('');
    return `<div class="page-head"><h1>Decisions</h1><span class="sub">${list.length} architecture decision${list.length > 1 ? 's' : ''}, newest first</span></div>
      <div class="dec-grid"><div class="card nopad dec-list">${rows}</div>${decisionDetail(sel)}</div>`;
  }

  function decisionDetail(d) {
    const [label, cls] = DEC_STATUS[d.status] || [d.status, 'st-gray'];
    const alts = (d.alternatives || []).length
      ? `<ul class="alts">${d.alternatives.map((a) => `<li><b>${esc(a.option)}</b><span>${esc(a.why_not || 'Not chosen')}</span></li>`).join('')}</ul>`
      : '<div class="hint">No alternatives were recorded.</div>';
    const by = d.decided_by === 'user' ? 'You' : d.decided_by === 'claude' ? `Claude${d.session_label ? ` (${esc(d.session_label)})` : ''}` : esc(d.decided_by || '');
    const src = [];
    if (d.question_title) src.push(`Question: ${esc(d.question_title)}`);
    if (d.artifact_id) src.push(`<a href="#artifact/${esc(d.artifact_id)}" data-action="open-artifact">${esc(d.artifact_path || 'ADR file')}</a>`);
    return `<article class="card dec-detail">
      <div class="dec-top"><span class="mono dec-no">${esc(d.adr)}</span><span class="status ${cls}">${label}</span>
        ${d.superseded_by_number ? `<span class="sub">Superseded by ADR-${String(d.superseded_by_number).padStart(3, '0')}</span>` : ''}</div>
      <h1>${esc(d.title)}</h1>
      <div class="dec-sec"><span class="eyebrow-s">Decision</span><p>${esc(d.decision)}</p></div>
      ${d.context ? `<div class="dec-sec"><span class="eyebrow-s">Context</span><p>${esc(d.context)}</p></div>` : ''}
      ${d.rationale ? `<div class="dec-sec"><span class="eyebrow-s">Why</span><p>${esc(d.rationale)}</p></div>` : ''}
      <div class="dec-sec"><span class="eyebrow-s">Alternatives considered</span>${alts}</div>
      ${d.consequences ? `<div class="dec-sec"><span class="eyebrow-s">Consequences</span><p>${esc(d.consequences)}</p></div>` : ''}
      <div class="dec-foot"><span>Decided by <b>${by}</b> · ${ago(d.created_at)}</span>${src.length ? `<span>${src.join(' · ')}</span>` : ''}</div>
    </article>`;
  }

  // ---- Plan ----------------------------------------------------------------------

  const TASK = {
    todo: ['To do', 'st-gray'], in_progress: ['In progress', 'st-blue'], done: ['Done', 'st-green'], blocked: ['Blocked', 'st-red'],
  };

  function planPage() {
    const P = S.progress;
    const any = P.phases.some((ph) => ph.items.length);
    const cols = P.phases.map((ph) => {
      const done = ph.items.filter((i) => i.status === 'done').length;
      const cards = ph.items.map((i) => {
        const [label, cls] = TASK[i.status] || [i.status, 'st-gray'];
        return `<div class="task t-${esc(i.status)}"><div class="task-title">${esc(i.title)}</div>
          <div class="task-foot"><span class="status ${cls}">${label}</span>
          ${i.session_label ? `<span class="sub">${esc(i.session_label)}</span>` : ''}
          ${i.artifact_id ? `<a class="sub" href="#artifact/${esc(i.artifact_id)}" data-action="open-artifact">${esc((i.artifact_path || '').replace(/^docs\//, ''))}</a>` : ''}</div></div>`;
      }).join('');
      return `<section class="col ${P.current_phase === ph.id ? 'now' : ''}" aria-label="${esc(ph.name)}">
        <div class="col-head"><b>${esc(ph.name)}</b><span class="sub">${ph.items.length ? `${done} / ${ph.items.length}` : ''}</span></div>
        ${cards || '<div class="col-empty">Nothing here yet</div>'}</section>`;
    }).join('');
    const sessions = P.sessions.length ? P.sessions.map((s) => `<div class="sess-row"><span class="dot" style="background:${s.status === 'waiting_on_user' ? '#F59E0B' : s.status === 'paused' ? '#6B6F7A' : '#4ADE80'}"></span>
        <b>${esc(s.label)}</b><span>${esc(s.tasks_in_progress && s.tasks_in_progress.length ? s.tasks_in_progress.join(' · ') : s.current_activity || 'Idle')}</span></div>`).join('')
      : '<div class="empty">No Claude session is connected.</div>';
    return `<div class="page-head"><h1>Plan</h1><span class="sub">What Claude is building, by phase</span></div>
      ${any ? '' : '<div class="hint">The board fills in when Claude starts tracking tasks (it reports them as it goes). A rollback from the Artifacts history adds its revert task here.</div>'}
      <div class="board">${cols}</div>
      <div class="card"><h2>What each session is doing</h2>${sessions}</div>`;
  }

  // ---- Tests ---------------------------------------------------------------------

  const TEST = { pass: ['Pass', 'st-green'], fail: ['Fail', 'st-red'], skip: ['Skipped', 'st-gray'], not_run: ['Not run', 'st-gray'] };

  function testsPage() {
    const T = S.tests;
    if (!T || !T.totals.total) {
      return `<div class="page-head"><h1>Tests</h1><span class="sub">What the test suite checks</span></div>
        <div class="card"><div class="empty">No test results yet. When Claude runs your tests (go test -json, pytest -v, jest --json), Lantern reads the output here and Claude adds a plain-English line for each test.</div></div>`;
    }
    const t = T.totals;
    const tile = (n, label, cls) => `<div class="tile ${cls}"><b>${n}</b><span>${label}</span></div>`;
    const uncovered = (T.uncovered || []).length
      ? `<div class="card warnbox"><h2>Requirements with no test</h2><ul>${T.uncovered.map((u) => `<li>${esc(u.requirement)}${u.source ? `<span class="sub"> · ${esc(u.source)}</span>` : ''}</li>`).join('')}</ul></div>` : '';
    const files = T.files.map((f) => `<section class="card nopad tfile"><div class="tf-head"><span class="mono">${esc(f.file)}</span>
        <span class="sub">${f.tests.length} test${f.tests.length > 1 ? 's' : ''}${f.failing ? ` · ${f.failing} failing` : ''}</span></div>
      ${f.tests.map((c) => {
    const [label, cls] = TEST[c.status] || [c.status, 'st-gray'];
    return `<div class="tcase ${c.status === 'fail' ? 'failing' : ''}"><div class="tc-main"><span class="status ${cls}">${label}</span>
          <span class="tc-name mono">${esc(c.name)}</span></div>
          ${c.checks ? `<div class="tc-checks">${esc(c.checks)}</div>` : '<div class="tc-checks muted">No plain-English description yet.</div>'}
          ${c.covers ? `<div class="sub">Covers: ${esc(c.covers)}</div>` : ''}
          ${c.skip_reason ? `<div class="sub">Skipped: ${esc(c.skip_reason)}</div>` : ''}
          ${c.status === 'fail' ? `<pre class="source err">${esc(c.error || 'failed')}</pre>${c.verdict ? `<div class="verdict"><b>Claude’s verdict:</b> ${esc(c.verdict)}</div>` : '<div class="sub">Claude has not said yet whether the test or the code is wrong.</div>'}` : ''}
        </div>`;
  }).join('')}</section>`).join('');
    return `<div class="page-head"><h1>Tests</h1><span class="sub">${t.total} test${t.total > 1 ? 's' : ''}${T.last_run_at ? ` · last run ${ago(T.last_run_at)}` : ''}</span></div>
      <div class="tiles">${tile(t.pass, 'Passing', 'ok')}${tile(t.fail, 'Failing', t.fail ? 'bad' : '')}${tile(t.skip, 'Skipped', '')}${tile(t.not_run, 'Not run', '')}</div>
      ${uncovered}${files}`;
  }

  // ---- Activity ------------------------------------------------------------------

  const FILTERS = [
    ['all', 'Everything', ''],
    ['questions', 'Questions', 'question.'],
    ['artifacts', 'Artifacts', 'artifact.,comment.'],
    ['decisions', 'Decisions', 'decision.'],
    ['you', 'Your messages', 'message.,comment.sent'],
    ['sessions', 'Sessions', 'session.'],
  ];

  async function loadActivity() {
    const f = FILTERS.find((x) => x[0] === S.activity.filter) || FILTERS[0];
    S.activity.loading = true;
    try {
      const r = await api('GET', `/api/events?limit=200${f[2] ? `&type=${encodeURIComponent(f[2])}` : ''}`);
      S.activity.events = r.events;
    } catch (err) { toast(err.message); }
    S.activity.loading = false;
    render();
  }

  function activityPage() {
    const chips = FILTERS.map(([id, label]) => `<button type="button" class="chip-f" aria-pressed="${S.activity.filter === id}" data-action="activity-filter" data-f="${id}">${label}</button>`).join('');
    const evs = S.activity.events;
    const multi = getState().sessions.length > 1;
    const rows = !evs ? '<div class="empty">Loading…</div>' : evs.length ? evs.map((e) => `<div class="ev">
      <span class="t">${hhmm(e.created_at)}</span><span class="d">${new Date(e.created_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}</span>
      <span class="txt">${multi && e.session_label ? `<span class="ses">${esc(e.session_label)} · </span>` : ''}${esc(e.payload.text || e.type)}</span></div>`).join('')
      : '<div class="empty">Nothing in this category yet.</div>';
    return `<div class="page-head"><h1>Activity</h1><span class="sub">Everything that happened in this project, newest first</span></div>
      <div class="chips-f" role="group" aria-label="Filter">${chips}</div>
      <div class="card"><div class="feed long">${rows}</div></div>`;
  }

  // ---- "Claude went ahead with…" (non-blocking questions) ----------------------------

  function assumedSection(open, labelOf) {
    const items = open.filter((q) => !q.blocking);
    if (!items.length) return '';
    return `<section class="stack" style="gap:10px"><h2 style="margin:0;font-size:15px;color:var(--text-2)">Claude went ahead: keep or change</h2>
      <div class="hint">Claude didn’t wait for these. It used its pick and carried on. Keep it, or change it and Claude adjusts.</div>
      ${items.map((q) => assumedCard(q, labelOf)).join('')}</section>`;
  }

  function assumedCard(q, labelOf) {
    const picked = labelOf(q, q.recommended);
    const changing = Object.prototype.hasOwnProperty.call(S.change, q.id);
    let form = '';
    if (changing) {
      const cur = S.change[q.id];
      const opts = q.kind === 'free_text'
        ? `<textarea class="field" rows="2" data-bind="change-text" data-q="${esc(q.id)}" id="chg-${esc(q.id)}" placeholder="What should Claude do instead?">${esc(cur || '')}</textarea>`
        : `<div class="chips" role="radiogroup" aria-label="Change to">${q.options.map((o) => `<button type="button" class="chip" role="radio" aria-checked="${cur === o.id}" data-action="change-pick" data-q="${esc(q.id)}" data-opt="${esc(o.id)}" title="${esc(o.detail || '')}">${esc(o.label)}</button>`).join('')}</div>`;
      form = `${opts}<div class="actions"><button type="button" class="btn primary small" data-action="change-save" data-q="${esc(q.id)}" ${cur ? '' : 'disabled'}>Change it</button>
        <button type="button" class="btn small" data-action="change-cancel" data-q="${esc(q.id)}">Cancel</button></div>`;
    } else {
      form = `<div class="actions"><button type="button" class="btn primary small" data-action="keep" data-q="${esc(q.id)}">Keep it</button>
        <button type="button" class="btn small" data-action="change-start" data-q="${esc(q.id)}">Change</button></div>`;
    }
    return `<article class="q compact assumed"><div class="q-meta"><span class="flag soft">WENT AHEAD</span><span>${esc(q.session_label || 'Claude')} · ${ago(q.created_at)}</span></div>
      <h3>${esc(q.title)}</h3>${q.body ? `<p class="q-body">${esc(q.body)}</p>` : ''}
      <p class="went">Claude is going with <b>${esc(picked || 'its pick')}</b>.</p>${form}</article>`;
  }

  async function settle(id, body) {
    try {
      const r = await api('POST', `/api/questions/${encodeURIComponent(id)}/answer`, body);
      delete S.change[id];
      ctx.applyAnswered(r.question);
      toast(body.keep ? 'Kept. Claude carries on as planned.' : 'Changed. Claude is told to adjust.');
    } catch (err) {
      if (err.status === 409) toast('That question was already settled.'); else toast(err.message);
    }
    render();
  }

  // ---- command bar -----------------------------------------------------------------

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recog = null;

  function autoWhy() {
    const st = getState();
    const live = st.sessions.filter((s) => s.status !== 'ended');
    if (!live.length) return 'No session is connected: pick New session to start one';
    const route = ctx.route();
    if (route.tab === 'artifact') {
      const row = ctx.artifactRow(route.id);
      if (row && row.session_label) return `Auto: goes to ${row.session_label}, which published this file`;
    }
    const recent = live.slice().sort((a, b) => String(b.last_seen_at).localeCompare(String(a.last_seen_at)))[0];
    return `Auto: goes to ${recent.label}, the most recently active session`;
  }

  function commandBar() {
    const st = getState();
    const live = st.sessions.filter((s) => s.status !== 'ended');
    const C = S.cmd;
    const opts = [['auto', 'Auto (best session)'], ...live.map((s) => [s.id, `${s.label}${s.current_activity ? ` · ${s.current_activity}` : ''}`]), ['all', 'All sessions'], ['new', 'New session']]
      .map(([v, l]) => `<option value="${esc(v)}" ${C.target === v ? 'selected' : ''}>${esc(l.length > 60 ? l.slice(0, 59) + '…' : l)}</option>`).join('');
    const hint = C.error ? `<span class="cmd-err" role="alert">${esc(C.error)}</span>`
      : C.note ? `<span class="cmd-note" role="status">${C.note}</span>`
        : C.target === 'auto' ? `<span class="cmd-hint">${esc(autoWhy())}</span>`
          : C.target === 'new' ? '<span class="cmd-hint">Starts a headless Claude run in this folder with your message as its first prompt</span>'
            : C.target === 'all' ? '<span class="cmd-hint">Every live session gets this</span>' : '';
    const MIC = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
    const STOP = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
    return `<div class="cmdbar" role="region" aria-label="Message Claude"><div class="cmd-inner">
      <div class="cmd-row">
        <label class="cmd-to"><span>To</span><select class="cmd-select" id="cmd-target" data-bind="cmd-target" aria-label="Send to">${opts}</select></label>
        <input id="cmd-text" class="cmd-text" type="text" data-bind="cmd-text" value="${esc(C.text)}" placeholder="${C.listening ? 'Listening…' : 'Tell Claude something, or ask it to change course'}" autocomplete="off" aria-label="Message to Claude">
        ${SR ? `<button type="button" class="cmd-mic ${C.listening ? 'on' : ''}" data-action="mic" aria-pressed="${C.listening}" aria-label="${C.listening ? 'Stop listening' : 'Speak your message'}" title="${C.listening ? 'Stop listening' : 'Speak your message'}">${C.listening ? STOP : MIC}</button>` : ''}
        <button type="button" class="cmd-send" data-action="cmd-send" ${C.busy || !C.text.trim() ? 'disabled' : ''}>${C.busy ? 'Sending…' : 'Send'}</button>
      </div>
      ${hint ? `<div class="cmd-sub">${hint}</div>` : ''}</div></div>`;
  }

  async function sendCommand() {
    const C = S.cmd;
    const text = C.text.trim();
    if (!text || C.busy) return;
    const r = ctx.route();
    const context = {};
    if (r.tab === 'artifact') context.artifact_id = r.id;
    C.busy = true;
    C.error = null;
    C.note = null;
    render();
    try {
      const res = await api('POST', '/api/messages', { body: text, target: C.target, channel: C.voice ? 'voice' : 'text', context });
      C.text = '';
      C.voice = false;
      if (C.target === 'new') C.note = 'Started a new Claude run. It shows up under sessions when it connects.';
      else C.note = `Sent to <b>${esc(res.to)}</b>. It reads this at its next step.`;
      clearTimeout(sendCommand.t);
      sendCommand.t = setTimeout(() => { C.note = null; render(); }, 8000);
    } catch (err) { C.error = err.message; }
    C.busy = false;
    render();
  }

  function toggleMic() {
    const C = S.cmd;
    if (!SR) return;
    if (C.listening && recog) { recog.stop(); return; }
    recog = new SR();
    recog.interimResults = true;
    recog.continuous = false;
    recog.lang = navigator.language || 'en-US';
    const base = C.text ? `${C.text.trim()} ` : '';
    recog.onresult = (e) => {
      let said = '';
      for (let i = 0; i < e.results.length; i++) said += e.results[i][0].transcript;
      C.text = base + said;
      C.voice = true;
      const el = document.getElementById('cmd-text');
      if (el) el.value = C.text; else render();
    };
    recog.onerror = (e) => { C.error = e.error === 'not-allowed' ? 'The browser blocked the microphone. Allow it in the address bar, or type instead.' : `Voice input stopped: ${e.error}`; };
    recog.onend = () => { C.listening = false; render(); };
    C.listening = true;
    C.error = null;
    try { recog.start(); } catch { C.listening = false; }
    render();
  }

  // ---- top-bar controls ----------------------------------------------------------------

  function controls(p) {
    return `<button type="button" class="tb-btn ${p.paused ? 'on' : ''}" data-action="pause" aria-pressed="${!!p.paused}" title="${p.paused ? 'Let Claude carry on' : 'Stop Claude from changing anything until you resume'}">${p.paused ? '▶ Resume Claude' : '⏸ Pause Claude'}</button>
      <button type="button" class="tb-btn ${p.listen_mode ? 'on' : ''}" data-action="listen" aria-pressed="${!!p.listen_mode}" title="When Claude finishes, it waits up to ${esc(p.listen_minutes)} minutes for your next message instead of stopping">${p.listen_mode ? '● Listening' : '○ Listen mode'}</button>`;
  }

  async function togglePause() {
    const p = ctx.getProject();
    try { ctx.setProject(await api('POST', '/api/session/pause', { paused: !p.paused })); } catch (err) { toast(err.message); }
    render();
  }

  async function toggleListen() {
    const p = ctx.getProject();
    try { await api('POST', '/api/settings', { listen_mode: !p.listen_mode }); } catch (err) { toast(err.message); }
  }

  // ---- events + input -------------------------------------------------------------------

  function onEvent(msg) {
    const d = msg.data;
    switch (msg.type) {
      case 'decision.recorded':
      case 'decision.updated': {
        const i = S.decisions.findIndex((x) => x.id === d.id);
        if (i >= 0) S.decisions[i] = d; else S.decisions.unshift(d);
        S.decisions.sort((a, b) => b.number - a.number);
        return true;
      }
      case 'progress.updated': if (d && Array.isArray(d.phases)) S.progress = d; return true;
      case 'tests.updated': S.tests = d; return true;
      case 'activity.logged':
        if (ctx.getState().tab === 'activity' && S.activity.events) loadActivity();
        return false;
      default: return false;
    }
  }

  function onClick(a, el) {
    switch (a) {
      case 'pick-decision': S.selDecision = el.dataset.id; render(); return true;
      case 'activity-filter': S.activity.filter = el.dataset.f; S.activity.events = null; render(); loadActivity(); return true;
      case 'keep': settle(el.dataset.q, { keep: true }); return true;
      case 'change-start': S.change[el.dataset.q] = ''; render(); return true;
      case 'change-cancel': delete S.change[el.dataset.q]; render(); return true;
      case 'change-pick': S.change[el.dataset.q] = el.dataset.opt; render(); return true;
      case 'change-save': settle(el.dataset.q, { answer: S.change[el.dataset.q] }); return true;
      case 'cmd-send': sendCommand(); return true;
      case 'mic': toggleMic(); return true;
      case 'pause': togglePause(); return true;
      case 'listen': toggleListen(); return true;
      default: return false;
    }
  }

  function onInput(el) {
    const b = el.dataset && el.dataset.bind;
    if (b === 'cmd-text') {
      const was = !!S.cmd.text.trim();
      S.cmd.text = el.value;
      S.cmd.voice = S.cmd.voice && !!el.value;
      if (was !== !!el.value.trim()) render();
      return true;
    }
    if (b === 'change-text') {
      const was = !!S.change[el.dataset.q];
      S.change[el.dataset.q] = el.value;
      if (was !== !!el.value) render();
      return true;
    }
    return false;
  }

  function onChange(el) {
    if (el.dataset && el.dataset.bind === 'cmd-target') { S.cmd.target = el.value; S.cmd.error = null; S.cmd.note = null; render(); return true; }
    return false;
  }

  function onKey(ev) {
    const el = ev.target;
    if (ev.key === 'Enter' && el.dataset && el.dataset.bind === 'cmd-text') { ev.preventDefault(); sendCommand(); return true; }
    return false;
  }

  function enter(tab) {
    if (tab === 'activity' && !S.activity.events && !S.activity.loading) loadActivity();
  }

  const counts = () => ({
    decisions: S.decisions.filter((d) => d.status === 'provisional').length,
    failing: S.tests ? S.tests.totals.fail : 0,
    running: S.progress.phases.reduce((n, ph) => n + ph.items.filter((i) => i.status === 'in_progress').length, 0),
  });

  return {
    S, setBootstrap, decisionsPage, planPage, testsPage, activityPage, assumedSection, commandBar, controls,
    onEvent, onClick, onInput, onChange, onKey, enter, counts,
  };
};
