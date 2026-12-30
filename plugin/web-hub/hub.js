'use strict';
// Lantern Hub UI. Plain JS, no build step. It talks only to the hub server
// (/hub-api), never to project daemons. Every label comes from ~/.lantern.

(() => {
  const S = {
    loaded: false, fatal: null, projects: [], totals: null, settings: null, platform: '', home: '',
    filter: 'all', search: '', menu: null, view: location.hash === '#tray' ? 'tray' : 'hub',
    modal: null, // {type:'new'|'settings'|'confirm'|'locate', ...}
    busy: {},
  };
  const app = document.getElementById('app');
  const modalEl = document.getElementById('modal');
  const toastEl = document.getElementById('toast');
  const LOGO = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#FBBF24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6"/><path d="M12 3v2"/><path d="M8 7h8l1 3v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8z"/><path d="M12 12v4"/></svg>';

  const esc = (v) => String(v === null || v === undefined ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const tilde = (p) => (S.home && p && p.startsWith(S.home) ? `~${p.slice(S.home.length)}` : p);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  function ago(iso) {
    if (!iso) return '';
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 45) return 'just now';
    if (s < 90) return '1 min ago';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    const d = Math.round(s / 86400);
    return d === 1 ? 'yesterday' : `${d} days ago`;
  }
  const idle = (iso) => {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (s < 90) return 'active just now';
    if (s < 3600) return `active ${Math.round(s / 60)} min ago`;
    if (s < 86400) return `idle for ${Math.round(s / 3600)} h`;
    return `idle for ${Math.round(s / 86400)} d`;
  };

  async function api(method, path, body) {
    const res = await fetch(`/hub-api${path}`, {
      method, credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) { const e = new Error((data && data.error) || `HTTP ${res.status}`); e.status = res.status; e.body = data; throw e; }
    return data;
  }

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('on');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => toastEl.classList.remove('on'), 4500);
  }

  // ---- derived -------------------------------------------------------------------------

  const sum = (p) => p.summary || null;
  const needs = (p) => { const s = sum(p); return !!(s && (s.blocking_questions || s.pending_reviews || s.failing_tests)); };
  const waitingOnYou = (p) => p.running && sum(p) && sum(p).blocking_questions > 0;

  function repos() {
    const by = new Map();
    for (const p of S.projects) if (p.repo_root) by.set(p.repo_root, (by.get(p.repo_root) || []).concat(p));
    return [...by.entries()].filter(([, list]) => list.length > 1).map(([root, list]) => ({ root, name: root.split('/').pop(), n: list.length }));
  }

  function visible() {
    const q = S.search.trim().toLowerCase();
    let list = S.projects.slice();
    if (S.filter === 'needs') list = list.filter(needs);
    else if (S.filter === 'running') list = list.filter((p) => p.running);
    else if (S.filter === 'stopped') list = list.filter((p) => !p.running);
    else if (S.filter.startsWith('repo:')) list = list.filter((p) => p.repo_root === S.filter.slice(5));
    if (q) list = list.filter((p) => `${p.name} ${p.root} ${p.project_name}`.toLowerCase().includes(q));
    const rank = (p) => (p.pinned ? 0 : 1) * 10 + (p.missing ? 5 : needs(p) && p.running ? 0 : p.running ? 1 : needs(p) ? 2 : 3);
    return list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  // ---- the project list ------------------------------------------------------------------

  function row(p) {
    const s = sum(p);
    const repoList = repos().find((r) => r.root === p.repo_root);
    const need = waitingOnYou(p);
    const dot = p.missing ? 'miss' : need ? 'need' : p.running ? 'run' : '';
    let state;
    if (p.missing) state = '<span class="state bad">Folder not found — moved or deleted?</span>';
    else if (p.running) {
      const n = s ? s.sessions.length : 0;
      state = `<span class="state">Running on :${esc(p.port)} · ${plural(n, 'session')}${s && s.last_activity_at ? ` · ${esc(idle(s.last_activity_at))}` : ''}</span>`;
    } else state = `<span class="state">Stopped · last active ${esc(ago(p.last_active_at || (s && s.last_activity_at) || p.last_opened_at) || 'a while ago')}</span>`;
    const chips = !p.missing && s ? [
      s.blocking_questions ? `<span class="chip q">${plural(s.blocking_questions, 'question')}</span>` : '',
      s.pending_reviews ? `<span class="chip r">${plural(s.pending_reviews, 'review')}</span>` : '',
      s.failing_tests ? `<span class="chip t">${s.failing_tests} failing test${s.failing_tests === 1 ? '' : 's'}</span>` : '',
    ].join('') : '';
    const busy = S.busy[p.id];
    const acts = p.missing
      ? `<button class="btn" data-a="locate" data-id="${esc(p.id)}">Locate folder</button><button class="btn link" data-a="forget" data-id="${esc(p.id)}">Forget</button>`
      : `<button class="btn dark" data-a="open" data-id="${esc(p.id)}" ${busy ? 'disabled' : ''}>${busy === 'open' ? 'Opening…' : 'Open dashboard'}</button>
         <button class="btn" data-a="${p.running ? 'stop' : 'start'}" data-id="${esc(p.id)}" ${busy ? 'disabled' : ''}>${busy === 'start' ? 'Starting…' : busy === 'stop' ? 'Stopping…' : p.running ? 'Stop' : 'Start'}</button>
         <button class="btn" data-a="terminal" data-id="${esc(p.id)}" title="Open a terminal here and run claude" aria-label="Open in terminal">&gt;_</button>`;
    const menu = S.menu === p.id ? `<div class="menu" role="menu">
        <button role="menuitem" data-a="editor" data-id="${esc(p.id)}" ${p.missing ? 'disabled' : ''}>Open in editor</button>
        <button role="menuitem" data-a="reveal" data-id="${esc(p.id)}" ${p.missing ? 'disabled' : ''}>Reveal folder</button>
        <button role="menuitem" data-a="pin" data-id="${esc(p.id)}">${p.pinned ? 'Unpin' : 'Pin to top'}</button>
        ${p.missing ? '' : `<button role="menuitem" data-a="forget" data-id="${esc(p.id)}" class="danger">Forget project</button>`}</div>` : '';
    return `<article class="row ${need ? 'needs' : ''} ${p.running || p.missing ? '' : 'stopped'}" aria-label="${esc(p.name)}">
      <span class="dotc ${dot}" aria-hidden="true"></span>
      <div class="info"><div class="l1"><span class="name">${p.pinned ? '★ ' : ''}${esc(p.name)}</span>
        ${s && s.phase && !p.missing ? `<span class="tag">${esc(s.phase)}</span>` : ''}
        ${repoList ? `<span class="inrepo">in ${esc(repoList.name)}</span>` : ''}</div>
        <span class="path mono" title="${esc(p.root)}">${esc(tilde(p.root))}</span>${state}</div>
      <div class="chips">${chips}</div>
      <div class="acts">${acts}<button class="btn link" data-a="menu" data-id="${esc(p.id)}" aria-label="More actions" aria-haspopup="menu" aria-expanded="${S.menu === p.id}">···</button>${menu}</div>
    </article>`;
  }

  function sidebar() {
    const t = S.totals;
    const nb = (id, label, count, cls) => `<button class="nav-b" data-a="filter" data-f="${id}" aria-current="${S.filter === id}"><span>${label}</span><span class="pillc ${cls || ''}">${count}</span></button>`;
    const needsN = S.projects.filter(needs).length;
    const rs = repos();
    return `<aside class="side"><h4>Projects</h4>
      ${nb('all', 'All projects', t.projects)}${nb('needs', 'Needs you', needsN, needsN ? 'warn' : '')}${nb('running', 'Running', t.running, t.running ? 'ok' : '')}${nb('stopped', 'Stopped', S.projects.filter((p) => !p.running).length)}
      ${rs.length ? `<h4>Repos</h4>${rs.map((r) => `<button class="repo-b" data-a="filter" data-f="repo:${esc(r.root)}" aria-current="${S.filter === `repo:${r.root}`}"><b>${esc(r.name)}</b><span>${plural(r.n, 'project')} inside</span></button>`).join('')}` : ''}
      <div class="side-note">Lantern finds projects on its own: each one registers in <span class="mono">~/.lantern</span> the first time it runs.</div></aside>`;
  }

  function hubPage() {
    const t = S.totals;
    const list = visible();
    const sub = [`${t.running} running`, t.blocking ? `${plural(t.blocking, 'question')} waiting on you` : 'nothing waiting on you'].join(' · ');
    const empty = !S.projects.length
      ? 'No projects yet. Click <b>New Lantern</b> to start one, or run <span class="mono">lantern open</span> in any folder: it shows up here.'
      : 'No project matches.';
    return `<div class="hub"><header class="top">${LOGO}<b>Lantern Hub</b><span class="stat">${esc(sub)}</span><span class="grow"></span>
        <button class="icon-btn" data-a="tray" title="Menu bar view" aria-label="Menu bar view">▾</button>
        <button class="icon-btn" data-a="settings" title="Settings" aria-label="Settings">⚙</button></header>
      <div class="body">${sidebar()}<main class="main">
        <div class="head"><h1>${S.filter === 'needs' ? 'Needs you' : S.filter === 'running' ? 'Running' : S.filter === 'stopped' ? 'Stopped' : S.filter.startsWith('repo:') ? esc(S.filter.split('/').pop()) : 'All projects'}</h1>
          <input id="search" class="search" type="search" placeholder="Search projects or folders" value="${esc(S.search)}" aria-label="Search projects or folders">
          <button class="btn blue" data-a="new">＋ New Lantern</button></div>
        ${list.length ? list.map(row).join('') : `<div class="empty">${empty}</div>`}
      </main></div></div>`;
  }

  // ---- the menu-bar tray view ---------------------------------------------------------------

  function trayPage() {
    const running = S.projects.filter((p) => p.running);
    const waits = [];
    for (const p of running) {
      const s = sum(p);
      if (!s) continue;
      for (const w of s.waiting || []) waits.push({ p, text: `${w.session_label || 'Claude'} asks: ${w.title}`, at: w.created_at, tab: 'questions' });
      if (s.pending_reviews) waits.push({ p, text: `${plural(s.pending_reviews, 'document')} ready for your review`, at: s.last_activity_at, tab: 'artifacts' });
      if (s.failing_tests) waits.push({ p, text: `${s.failing_tests} failing test${s.failing_tests === 1 ? '' : 's'}`, at: s.last_activity_at, tab: 'tests' });
    }
    waits.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const on = S.settings && S.settings.notifications && Object.values(S.settings.notifications).some(Boolean);
    return `<div class="tray"><div class="t-head"><b>Lantern</b><span class="sub">${plural(running.length, 'project')} running</span></div>
      ${waits.length ? `<div class="t-sec warn">Waiting on you</div>${waits.map((w) => `<button class="t-item" data-a="tray-open" data-id="${esc(w.p.id)}" data-tab="${w.tab}"><span class="dotc need" style="margin-top:6px"></span><div class="t-body"><b>${esc(w.p.name)}</b><span>${esc(w.text)}</span></div><span class="when">${esc(ago(w.at))}</span></button>`).join('')}<hr>` : ''}
      <div class="t-sec">Running</div>
      ${running.length ? running.map((p) => { const s = sum(p); return `<button class="t-run" data-a="tray-open" data-id="${esc(p.id)}"><span><span class="dotc ${waitingOnYou(p) ? 'need' : 'run'}" style="display:inline-block;margin-right:8px"></span>${esc(p.name)}</span><span class="sub">:${esc(p.port)} · ${s && s.sessions.length ? plural(s.sessions.length, 'session') : 'idle'}</span></button>`; }).join('') : '<div class="t-run sub">Nothing is running.</div>'}
      <hr><button class="t-act" data-a="hub">Open Lantern Hub</button><button class="t-act" data-a="new">New Lantern…</button>
      <button class="t-act" data-a="toggle-notify"><span>Notifications</span><span class="sub">${on ? 'On' : 'Off'}</span></button>
      <button class="t-act sub" data-a="quit">Quit hub (projects keep running)</button></div>`;
  }

  // ---- dialogs --------------------------------------------------------------------------------

  function newDialog() {
    const M = S.modal;
    const c = M.check;
    const checks = [];
    if (M.mode === 'existing' && c) {
      if (!c.exists) checks.push(['bad', '✕', 'That folder does not exist']);
      else if (!c.is_dir) checks.push(['bad', '✕', 'That is not a folder']);
      else {
        if (c.git && c.git.inside) checks.push(['', '✓', `Inside a git repository${c.git.branch ? ` (${esc(c.git.branch)} branch, ${c.git.clean ? 'clean' : 'uncommitted changes'})` : ''}`]);
        else checks.push(['warn', '!', 'Not inside a git repository (fine for Lantern, but nothing is versioned)']);
        if (c.off) checks.push(['bad', '✕', 'Lantern is switched off here. Run “lantern on” in the folder first']);
        else if (c.has_lantern) checks.push(['info', 'i', 'This folder already has Lantern: the hub will register and open it']);
        else checks.push(['', '✓', 'No .lantern folder yet: Lantern will set it up']);
        if (c.plugin_installed === true) checks.push(['info', 'i', 'Lantern is installed for this machine, so nothing else is needed']);
        else if (c.plugin_installed === false) checks.push(['warn', '!', 'The Lantern plugin is not installed for Claude Code yet. Run the install command first, or Claude will not see Lantern']);
      }
    }
    const radio = (v, title, desc) => `<button type="button" class="radio" role="radio" aria-checked="${M.start_claude === v}" data-a="m-start" data-v="${v}"><i></i><div><b>${title}</b><span>${desc}</span></div></button>`;
    const ok = M.mode === 'existing' ? !!(c && c.exists && c.is_dir && !c.off) : !!(M.parent && M.folder_name.trim());
    return `<div class="scrim"><div class="dialog" role="dialog" aria-modal="true" aria-label="Start Lantern"><h2>Start Lantern</h2>
      <div class="seg" role="group"><button data-a="m-mode" data-v="existing" aria-pressed="${M.mode === 'existing'}">Existing folder</button><button data-a="m-mode" data-v="new" aria-pressed="${M.mode === 'new'}">New folder</button></div>
      ${M.mode === 'existing' ? `<label class="lbl" for="m-folder">Folder</label>
        <div class="pickrow"><input id="m-folder" class="field mono" data-b="folder" value="${esc(M.folder)}" placeholder="/Users/you/code/my-project"><button class="btn" data-a="m-pick">Choose…</button></div>
        ${checks.length ? `<div class="checks">${checks.map(([k, g, t]) => `<div><span class="ck ${k}">${g}</span><span>${t}</span></div>`).join('')}</div>` : ''}`
    : `<label class="lbl" for="m-parent">Parent folder</label>
        <div class="pickrow"><input id="m-parent" class="field mono" data-b="parent" value="${esc(M.parent)}"><button class="btn" data-a="m-pick">Choose…</button></div>
        <label class="lbl" for="m-fname">Folder name</label><input id="m-fname" class="field mono" data-b="folder_name" value="${esc(M.folder_name)}" placeholder="coupon-engine">
        <label class="lbl"><input type="checkbox" data-b="git_init" ${M.git_init ? 'checked' : ''}> Run git init in it</label>`}
      <label class="lbl" for="m-name">Project name</label><input id="m-name" class="field" data-b="name" value="${esc(M.name)}" placeholder="${esc(M.mode === 'existing' && c ? c.default_name : M.folder_name || 'project-name')}">
      <label class="lbl" for="m-inst">What do you want to build? <span>Optional. Claude starts here and asks its questions in the dashboard.</span></label>
      <textarea id="m-inst" class="field" rows="3" data-b="instruction" placeholder="A coupon service for merchants: …">${esc(M.instruction)}</textarea>
      <label class="lbl">Start Claude</label>
      ${radio('terminal', 'Open Claude in Terminal', 'Opens your terminal in the folder and starts claude with your first instruction')}
      ${radio('background', 'Run in the background', 'Claude works without a terminal window; follow along in the dashboard')}
      ${radio('none', 'Don’t start Claude yet', 'Only set up Lantern; start Claude yourself later')}
      ${M.error ? `<div class="err" role="alert">${esc(M.error)}</div>` : ''}
      <div class="foot"><span class="note">Lantern will set up .lantern, add the project to the hub, start it on the next free port and open the dashboard.</span>
        <button class="btn" data-a="m-close">Cancel</button><button class="btn blue" data-a="m-create" ${ok && !M.busy ? '' : 'disabled'}>${M.busy ? 'Starting…' : 'Start Lantern'}</button></div></div></div>`;
  }

  function settingsDialog() {
    const s = S.settings;
    const sw = (k, label) => `<div class="set-row"><span>${label}</span><button class="switch" role="switch" aria-checked="${!!s.notifications[k]}" aria-label="${label}" data-a="set-notify" data-k="${k}"></button></div>`;
    const sel = (key, opts) => `<select class="field" style="width:200px" data-b="set-${key}">${opts.map(([v, l]) => `<option value="${v}" ${s[key] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    return `<div class="scrim"><div class="dialog small" role="dialog" aria-modal="true" aria-label="Settings"><h2>Settings</h2>
      <h4 class="sub" style="margin:0">Notify me when</h4>
      ${sw('blocking', 'A session asks a blocking question')}${sw('review', 'A document is ready for review')}${sw('tests', 'Tests start failing')}
      <h4 class="sub" style="margin:18px 0 0">This machine</h4>
      <div class="set-row"><span>Default folder for new projects</span><input class="field mono" style="width:200px" data-b="set-default_parent" value="${esc(s.default_parent)}"></div>
      <div class="set-row"><span>Terminal</span>${sel('terminal', [['default', 'System default'], ['Terminal', 'Terminal'], ['iTerm', 'iTerm']])}</div>
      <div class="set-row"><span>Editor</span>${sel('editor', [['vscode', 'VS Code'], ['cursor', 'Cursor'], ['jetbrains', 'JetBrains']])}</div>
      <div class="set-row"><span>Open dashboards in</span><span class="sub">your browser</span></div>
      <div class="foot"><span class="note">Saved as you change them (~/.lantern/hub.json).</span><button class="btn dark" data-a="m-close">Done</button></div></div></div>`;
  }

  function confirmDialog() {
    const M = S.modal;
    return `<div class="scrim"><div class="dialog small" role="alertdialog" aria-modal="true" aria-label="${esc(M.title)}"><h2>${esc(M.title)}</h2>
      <p>${esc(M.text)}</p>${M.reasons ? `<ul>${M.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
      <div class="foot"><span class="note">${esc(M.note || '')}</span><button class="btn" data-a="m-close">Cancel</button><button class="btn ${M.danger ? 'danger' : 'dark'}" data-a="m-confirm">${esc(M.confirm)}</button></div></div></div>`;
  }

  function locateDialog() {
    const M = S.modal;
    return `<div class="scrim"><div class="dialog small" role="dialog" aria-modal="true" aria-label="Locate folder"><h2>Locate folder</h2>
      <p class="sub">Where is <b>${esc(M.name)}</b> now? Pick the folder that contains its <span class="mono">.lantern</span> folder.</p>
      <div class="pickrow"><input id="m-locate" class="field mono" data-b="locate" value="${esc(M.path)}" placeholder="/Users/you/code/${esc(M.name)}"><button class="btn" data-a="m-pick">Choose…</button></div>
      ${M.error ? `<div class="err" role="alert">${esc(M.error)}</div>` : ''}
      <div class="foot"><span class="note"></span><button class="btn" data-a="m-close">Cancel</button><button class="btn dark" data-a="m-locate" ${M.path.trim() ? '' : 'disabled'}>Use this folder</button></div></div></div>`;
  }

  // ---- render ----------------------------------------------------------------------------------

  function renderModal() {
    const M = S.modal;
    const active = document.activeElement;
    const keep = modalEl.contains(active) && active.id ? { id: active.id, a: active.selectionStart, b: active.selectionEnd } : null;
    modalEl.innerHTML = !M ? '' : M.type === 'new' ? newDialog() : M.type === 'settings' ? settingsDialog() : M.type === 'confirm' ? confirmDialog() : locateDialog();
    if (keep) {
      const el = document.getElementById(keep.id);
      if (el) { el.focus(); try { el.setSelectionRange(keep.a, keep.b); } catch { /* not text */ } }
    }
  }

  function render() {
    if (S.fatal) { app.innerHTML = `<div class="fatal"><h2>Lantern Hub can't load</h2><p>${esc(S.fatal)}</p></div>`; return; }
    if (!S.loaded) { app.innerHTML = '<div class="fatal">Loading…</div>'; return; }
    const active = document.activeElement;
    const keep = active && app.contains(active) && active.id ? { id: active.id, a: active.selectionStart, b: active.selectionEnd } : null;
    app.innerHTML = S.view === 'tray' ? trayPage() : hubPage();
    if (keep) { const el = document.getElementById(keep.id); if (el) { el.focus(); try { el.setSelectionRange(keep.a, keep.b); } catch { /* no */ } } }
    const n = S.totals ? S.totals.blocking : 0;
    document.title = `${n ? `(${n}) ` : ''}Lantern Hub`;
  }

  // ---- actions --------------------------------------------------------------------------------------

  async function load() {
    try {
      const r = await api('GET', '/projects');
      S.projects = r.projects; S.totals = r.totals; S.settings = r.settings; S.platform = r.platform; S.home = r.home;
      S.loaded = true; S.fatal = null;
    } catch (err) {
      if (err.status === 401) S.fatal = 'This browser has no hub token. Run `lantern hub` and use the link it prints.';
      else if (!S.loaded) S.fatal = err.message;
    }
    render();
  }

  const find = (id) => S.projects.find((p) => p.id === id);

  async function withBusy(id, kind, fn) {
    S.busy[id] = kind; render();
    try { return await fn(); } catch (err) { toast(err.message); return null; } finally { delete S.busy[id]; await load(); }
  }

  async function openDashboard(id, tab) {
    const win = window.open('about:blank', '_blank');
    const r = await withBusy(id, 'open', () => api('POST', `/projects/${id}/open`, {}));
    if (r && r.url) { const url = tab ? `${r.url}#${tab}` : r.url; if (win) win.location.href = url; else location.href = url; } else if (win) win.close();
  }

  function stopProject(id, force) {
    const p = find(id);
    return withBusy(id, 'stop', async () => {
      try { await api('POST', `/projects/${id}/stop`, { force: !!force }); toast(`Stopped ${p.name}`); } catch (err) {
        if (err.status === 409 && err.body && err.body.busy) {
          S.modal = { type: 'confirm', title: `Stop ${p.name}?`, text: 'Claude is in the middle of something:', reasons: err.body.reasons, confirm: 'Stop anyway', danger: true, note: 'Nothing is deleted.', run: () => stopProject(id, true) };
          renderModal();
        } else throw err;
      }
    });
  }

  async function checkFolder() {
    const M = S.modal;
    if (!M || M.type !== 'new' || M.mode !== 'existing' || !M.folder.trim()) { if (M) M.check = null; renderModal(); return; }
    const seq = (M.seq = (M.seq || 0) + 1);
    try {
      const c = await api('POST', '/check-folder', { path: M.folder.trim() });
      if (S.modal === M && M.seq === seq) { M.check = c; if (!M.nameTouched) M.name = ''; renderModal(); }
    } catch (err) { M.error = err.message; renderModal(); }
  }

  async function pickFolder(target) {
    try {
      const r = await api('POST', '/pick-folder', {});
      if (!r.path) return;
      const M = S.modal;
      if (M.type === 'locate') M.path = r.path;
      else if (M.mode === 'new') M.parent = r.path; else { M.folder = r.path; await checkFolder(); }
      renderModal();
    } catch (err) { toast(err.message); }
    void target;
  }

  async function createProject() {
    const M = S.modal;
    M.busy = true; M.error = null; renderModal();
    try {
      const r = await api('POST', '/new', { mode: M.mode, folder: M.folder.trim(), parent: M.parent, folder_name: M.folder_name.trim(), git_init: M.git_init, name: M.name.trim() || undefined, instruction: M.instruction, start_claude: M.start_claude });
      S.modal = null; renderModal();
      if (r.claude === 'failed') toast(`Lantern started, but Claude didn't: ${r.claude_error}`);
      await load();
      window.open(r.url, '_blank');
    } catch (err) { M.busy = false; M.error = err.message; renderModal(); }
  }

  function openNew() {
    S.modal = { type: 'new', mode: 'existing', folder: '', parent: (S.settings && S.settings.default_parent) || '', folder_name: '', git_init: true, name: '', instruction: '', start_claude: 'terminal', check: null };
    renderModal();
    const el = document.getElementById('m-folder');
    if (el) el.focus();
  }

  async function saveSettings(patch) {
    try { S.settings = await api('POST', '/settings', patch); } catch (err) { toast(err.message); }
    renderModal(); render();
  }

  document.addEventListener('click', async (ev) => {
    const el = ev.target.closest('[data-a]');
    if (!el) { if (S.menu) { S.menu = null; render(); } return; }
    if (el.disabled) return;
    const a = el.dataset.a;
    const id = el.dataset.id;
    if (a !== 'menu' && S.menu) { S.menu = null; render(); }
    switch (a) {
      case 'filter': S.filter = el.dataset.f; render(); break;
      case 'menu': S.menu = S.menu === id ? null : id; render(); break;
      case 'open': openDashboard(id, waitingOnYou(find(id)) ? 'questions' : ''); break;
      case 'tray-open': openDashboard(id, el.dataset.tab || ''); break;
      case 'start': withBusy(id, 'start', async () => { await api('POST', `/projects/${id}/start`, {}); toast(`Started ${find(id).name}`); }); break;
      case 'stop': stopProject(id, false); break;
      case 'terminal': case 'editor': case 'reveal':
        try { await api('POST', `/projects/${id}/${a}`, {}); } catch (err) { toast(err.message); } break;
      case 'pin': await api('POST', `/projects/${id}/pin`, { pinned: !find(id).pinned }).catch((e) => toast(e.message)); load(); break;
      case 'forget': {
        const p = find(id);
        S.modal = { type: 'confirm', title: `Forget ${p.name}?`, text: 'It disappears from the hub. The folder and its .lantern/ stay exactly as they are, and it comes back if Lantern is started there again.', confirm: 'Forget', danger: true, run: async () => { await api('POST', `/projects/${id}/forget`, {}); await load(); } };
        renderModal(); break;
      }
      case 'locate': S.modal = { type: 'locate', id, name: find(id).name, path: '', error: null }; renderModal(); break;
      case 'new': S.modal = null; openNew(); break;
      case 'settings': S.modal = { type: 'settings' }; renderModal(); break;
      case 'tray': S.view = S.view === 'tray' ? 'hub' : 'tray'; history.replaceState(null, '', S.view === 'tray' ? '#tray' : '#'); render(); break;
      case 'hub': S.view = 'hub'; history.replaceState(null, '', '#'); render(); break;
      case 'toggle-notify': { const on = Object.values(S.settings.notifications).some(Boolean); await saveSettings({ notifications: { blocking: !on, review: !on, tests: !on } }); break; }
      case 'quit': try { await api('POST', '/quit', {}); } catch { /* going away */ } document.body.innerHTML = '<div class="fatal">Hub stopped. Your projects keep running. Run <code>lantern hub</code> to open it again.</div>'; break;
      case 'set-notify': await saveSettings({ notifications: { [el.dataset.k]: !S.settings.notifications[el.dataset.k] } }); break;
      case 'm-close': S.modal = null; renderModal(); break;
      case 'm-confirm': { const run = S.modal.run; S.modal = null; renderModal(); try { await run(); } catch (err) { toast(err.message); } break; }
      case 'm-mode': S.modal.mode = el.dataset.v; S.modal.error = null; renderModal(); if (S.modal.mode === 'existing') checkFolder(); break;
      case 'm-start': S.modal.start_claude = el.dataset.v; renderModal(); break;
      case 'm-pick': pickFolder(); break;
      case 'm-create': createProject(); break;
      case 'm-locate': {
        const M = S.modal;
        try { await api('POST', `/projects/${M.id}/locate`, { path: M.path.trim() }); S.modal = null; renderModal(); toast('Folder updated'); await load(); } catch (err) { M.error = err.message; renderModal(); }
        break;
      }
      default: break;
    }
  });

  document.addEventListener('input', (ev) => {
    const el = ev.target;
    if (el.id === 'search') { S.search = el.value; render(); return; }
    const b = el.dataset && el.dataset.b;
    if (!b) return;
    const M = S.modal;
    if (b === 'set-default_parent') { clearTimeout(saveSettings.t); saveSettings.t = setTimeout(() => saveSettings({ default_parent: el.value }), 500); return; }
    if (!M) return;
    if (b === 'git_init') M.git_init = el.checked;
    else if (b === 'locate') { const was = !!M.path.trim(); M.path = el.value; if (was !== !!el.value.trim()) renderModal(); }
    else {
      const was = M.mode === 'existing' ? !!(M.check && M.check.exists) : false;
      M[b] = el.value;
      if (b === 'name') M.nameTouched = true;
      if (b === 'folder') { clearTimeout(checkFolder.t); checkFolder.t = setTimeout(checkFolder, 350); }
      else if (b === 'folder_name' || b === 'parent') renderModal();
      void was;
    }
  });

  document.addEventListener('change', (ev) => {
    const b = ev.target.dataset && ev.target.dataset.b;
    if (b === 'git_init') { S.modal.git_init = ev.target.checked; return; }
    if (b && b.startsWith('set-') && b !== 'set-default_parent') saveSettings({ [b.slice(4)]: ev.target.value });
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && S.modal) { S.modal = null; renderModal(); }
    if (ev.key === 'Escape' && S.menu) { S.menu = null; render(); }
  });

  window.addEventListener('hashchange', () => { S.view = location.hash === '#tray' ? 'tray' : 'hub'; render(); });
  setInterval(() => { if (!S.modal) load(); else if (S.loaded) { api('GET', '/projects').then((r) => { S.projects = r.projects; S.totals = r.totals; render(); }).catch(() => {}); } }, 2500);
  load();
})();
