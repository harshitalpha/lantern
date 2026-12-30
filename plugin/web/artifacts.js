'use strict';
// Lantern dashboard, v1: the Artifacts list and the file viewer (View, History,
// Source, Diff), select-to-comment, Send to Claude, Approve and Restore.
// Loaded before app.js, which hands it the shared helpers. Every label comes
// from the daemon; nothing here is sample data.

window.LanternArtifacts = function create(ctx) {
  const { esc, ago, hhmm, api, render, toast, getProject } = ctx;

  const SP = window.LanternSpecs(ctx);

  const S = {
    list: [],
    filter: 'all',
    viewer: null,
  };

  const STATUS = {
    needs_review: ['Needs review', 'st-amber'],
    draft: ['Draft', 'st-blue'],
    sent_to_claude: ['Sent to Claude', 'st-blue'],
    approved: ['Approved', 'st-green'],
  };
  const KIND = {
    prd: 'PRD', design_doc: 'HLD', lld: 'LLD', api_spec: 'API spec', adr: 'ADR', data_schema: 'Data schema', free: 'Free-form',
  };
  const CAT_COLORS = ['#B45309', '#2F4AC0', '#1D6B36', '#6D3FD6', '#0E7490', '#9D174D'];

  const statusPill = (status) => {
    const [label, cls] = STATUS[status] || [status, 'st-gray'];
    return `<span class="status ${cls}">${esc(label)}</span>`;
  };
  const kindLabel = (a) => (a.format === 'html' ? 'HTML' : KIND[a.kind] || a.kind);
  const fileName = (p) => p.split('/').slice(-1)[0];

  function categories() {
    const p = getProject();
    const cats = ((p && p.categories) || []).map((c, i) => ({ ...c, color: CAT_COLORS[i % CAT_COLORS.length] }));
    const known = new Set(cats.map((c) => c.id));
    const extra = [...new Set(S.list.map((a) => a.category).filter((c) => c && !known.has(c)))];
    extra.forEach((id, i) => cats.push({ id, name: id, folder: '', color: CAT_COLORS[(cats.length + i) % CAT_COLORS.length] }));
    return cats;
  }

  // ---- list ------------------------------------------------------------------

  function setList(list) {
    S.list = list || [];
  }

  function upsertRow(row) {
    const i = S.list.findIndex((a) => a.id === row.id);
    if (i >= 0) S.list[i] = row; else S.list.unshift(row);
    S.list.sort((x, y) => String(y.updated_at || '').localeCompare(String(x.updated_at || '')));
  }

  const count = () => S.list.length;
  const needsReview = () => S.list.filter((a) => a.status === 'needs_review' || a.status === 'draft').length;

  function card(a, cat) {
    const color = cat ? cat.color : '#6B6F7A';
    const meta = [`v${a.current_version}`, a.published_at ? hhmm(a.published_at) : '', a.session_label || '']
      .filter(Boolean).join(' · ');
    const approved = a.approved_version ? ` · approved v${a.approved_version}` : '';
    return `<a class="art-card" href="#artifact/${esc(a.id)}" style="border-top-color:${color}" data-action="open-artifact" data-id="${esc(a.id)}">
      <div class="art-top"><span class="art-name mono">${esc(a.path.replace(/^docs\//, ''))}</span>${statusPill(a.status)}</div>
      <div class="art-sum">${esc(a.summary || a.title)}</div>
      <div class="art-foot"><span class="kind">${esc(kindLabel(a))}</span>
        <span class="sub">${esc(meta)}${esc(approved)}</span>
        ${a.pending_comments ? `<span class="sub warn-text">${a.pending_comments} unsent comment${a.pending_comments > 1 ? 's' : ''}</span>` : ''}
      </div>
      ${a.needs_input && a.needs_input.length ? `<div class="art-input">Needs your input: ${esc(a.needs_input[0])}${a.needs_input.length > 1 ? ` (+${a.needs_input.length - 1})` : ''}</div>` : ''}
    </a>`;
  }

  function overviewCard() {
    if (!S.list.length) {
      return '<div class="empty">Documents, specs and pages Claude publishes through Lantern are listed here. Nothing published yet.</div>';
    }
    const cats = categories();
    const rows = S.list.slice(0, 6).map((a) => {
      const cat = cats.find((c) => c.id === a.category);
      return `<a class="art-row" href="#artifact/${esc(a.id)}" data-action="open-artifact" data-id="${esc(a.id)}">
        <span class="art-name mono">${esc(a.path.replace(/^docs\//, ''))}</span>
        <span class="art-row-sum">${esc(a.summary || a.title)}</span>
        ${cat ? `<span class="cat-dot" title="${esc(cat.name)}" style="background:${cat.color}"></span>` : ''}
        ${statusPill(a.status)}<span class="sub">v${a.current_version}</span></a>`;
    }).join('');
    return `${rows}${S.list.length > 6 ? `<button type="button" class="link-btn" data-action="tab" data-tab="artifacts">All ${S.list.length} files</button>` : ''}`;
  }

  function listPage() {
    const cats = categories();
    const shown = S.filter === 'all' ? S.list : S.list.filter((a) => a.category === S.filter);
    const chips = [{ id: 'all', name: 'All', color: null }, ...cats].map((c) => {
      const n = c.id === 'all' ? S.list.length : S.list.filter((a) => a.category === c.id).length;
      if (c.id !== 'all' && !n && S.filter !== c.id) return '';
      return `<button type="button" class="chip-f" aria-pressed="${S.filter === c.id}" data-action="filter-artifacts" data-cat="${esc(c.id)}">
        ${c.color ? `<span class="cat-dot" style="background:${c.color}"></span>` : ''}${esc(c.name)} <span class="sub">${n}</span></button>`;
    }).join('');
    let body;
    if (!S.list.length) {
      body = '<div class="card"><div class="empty">Nothing published yet. When Claude writes a document for you, it appears here with a summary and a reading guide, and you can comment on it and approve it.</div></div>';
    } else {
      const groups = [...cats, { id: null, name: 'Uncategorised', folder: '', color: '#6B6F7A' }].map((c) => {
        const items = shown.filter((a) => (a.category || null) === c.id);
        if (!items.length) return '';
        return `<section class="stack" style="gap:10px"><div class="cat-head"><span class="cat-sq" style="background:${c.color}"></span><h2>${esc(c.name)}</h2>
          <span class="sub">${items.length} file${items.length > 1 ? 's' : ''}</span>${c.folder ? `<span class="sub mono">${esc(c.folder)}</span>` : ''}</div>
          <div class="art-grid">${items.map((a) => card(a, c)).join('')}</div></section>`;
      }).join('');
      body = groups || '<div class="empty">No files in this category.</div>';
    }
    return `<div class="page-head"><h1>Artifacts</h1>
      <span class="sub">${S.list.length} file${S.list.length === 1 ? '' : 's'} Claude published through Lantern · click to open</span></div>
      <div class="chips-f" role="group" aria-label="Filter by category">${chips}</div>
      <div class="hint">Categories come from .lantern/lantern.json. Templates bring a default category; for free-form files Claude picks one when publishing.</div>
      ${body}`;
  }

  // ---- viewer ------------------------------------------------------------------

  async function open(id, tab = 'view', seq = null) {
    const V = { id, tab, seq, version: null, loading: true, error: null, data: null, versions: null, diff: null, restore: null, composer: { anchor: null, text: '', busy: false }, sending: false, approving: false };
    S.viewer = V;
    render();
    await reload();
    if (tab === 'diff') await loadDiff();
    if (tab === 'history') await ensureHistory();
  }

  async function reload() {
    const V = S.viewer;
    if (!V) return;
    try {
      const q = V.version ? `?version=${V.version}` : '';
      const [data, versions] = await Promise.all([
        api('GET', `/api/artifacts/${encodeURIComponent(V.id)}${q}`),
        api('GET', `/api/artifacts/${encodeURIComponent(V.id)}/versions`),
      ]);
      if (S.viewer !== V) return;
      V.data = data;
      V.versions = versions.versions;
      V.error = null;
      upsertRow(data.artifact);
    } catch (err) {
      V.error = err.status === 404 ? 'That file is not in Lantern (it may have been published in another project).' : err.message;
    }
    V.loading = false;
    render();
  }

  async function loadDiff() {
    const V = S.viewer;
    if (!V || !V.data) return;
    const cur = V.data.artifact.current_version;
    if (!V.diff) V.diff = { from: Math.max(1, cur - 1), to: cur, result: null };
    if (V.diff.from === V.diff.to) { V.diff.result = null; render(); return; }
    try {
      V.diff.result = await api('GET', `/api/artifacts/${encodeURIComponent(V.id)}/diff?from=${V.diff.from}&to=${V.diff.to}`);
      V.diff.error = null;
    } catch (err) { V.diff.error = err.message; }
    render();
  }

  async function ensureHistory() {
    const V = S.viewer;
    if (!V || !V.data) return;
    const cur = V.data.artifact.current_version;
    const sel = V.version || cur;
    if (sel !== cur) {
      try {
        const d = await api('GET', `/api/artifacts/${encodeURIComponent(V.id)}/diff?from=${cur}&to=${sel}`);
        V.restore = { version: sel, reason: (V.restore && V.restore.version === sel && V.restore.reason) || '', diff: d, busy: false, error: null };
      } catch (err) { V.restore = { version: sel, reason: '', diff: null, busy: false, error: err.message }; }
    } else V.restore = null;
    render();
  }

  const currentPage = (V) => (V.seq ? SP.pageKey(V.id, V.seq) : V.id);
  const pendingCount = (V) => V.data.comments.filter((c) => c.status === 'pending' && c.author === 'user' && c.page === currentPage(V)).length;

  function headerCard(V) {
    const a = V.data.artifact;
    const v = V.data.version;
    const h = v.header || {};
    const g = v.reading_guide || {};
    const needs = (h.needs_input || []).length
      ? `<ul>${h.needs_input.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '<span>Nothing open</span>';
    const changes = (h.changes || []).length
      ? `<ul>${h.changes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : `<span>${v.version === 1 ? 'First version' : 'No changes listed'}</span>`;
    const guide = ['must_read', 'skim', 'skip'].map((k) => {
      const items = g[k] || [];
      if (!items.length) return '';
      const label = { must_read: 'Must read', skim: 'Skim', skip: 'Safe to skip' }[k];
      return `<div class="guide-item g-${k}"><b>${label}</b><span>${items.map(esc).join(' · ')}</span></div>`;
    }).join('');
    return `<div class="card hdr">
      <h1>${esc(h.summary || a.title)}</h1>
      <div class="hdr-cols">
        <div class="hdr-box warn"><b>Needs your input</b>${needs}</div>
        <div class="hdr-box info"><b>Changed since last version</b>${changes}</div>
      </div>
      ${guide ? `<div class="guide"><span class="eyebrow">Reading guide</span><div class="guide-items">${guide}</div></div>` : ''}
    </div>`;
  }

  function viewBody(V) {
    const d = V.data;
    if (d.body === null) return '<div class="card"><div class="empty">The stored copy of this version is missing from .lantern/revisions/.</div></div>';
    if (d.format === 'html') {
      return `<div class="card doc-card"><div class="hint doc-hint">This page runs in a sandbox. You can’t select text inside it, so a comment goes on the whole page.</div>
        <iframe class="frame" title="${esc(d.artifact.title)}" sandbox="allow-scripts" src="${esc(d.frame_url)}"></iframe></div>`;
    }
    const t = d.artifact.template;
    const extra = t === 'api_spec' ? SP.apiSpec(V.id, d.data, d.comments) : t === 'data_schema' ? SP.erDiagram(d.data) : '';
    return `${extra}<div class="card doc-card"><div class="hint doc-hint"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 7V4h16v3M9 20h6M12 4v16"/></svg>
      Select any text to comment on it. Highlighted text already has comments.</div>
      <div class="doc" id="doc" data-version="${d.version.version}">${d.rendered}</div></div>`;
  }

  function sourceBody(V) {
    return `<div class="card"><pre class="source">${esc(V.data.body === null ? '' : V.data.body)}</pre></div>`;
  }

  function diffLines(lines, limit) {
    const real = lines.filter((l) => l.t === '…' || l.s.trim() !== '');
    const shown = limit ? real.filter((l) => l.t !== ' ' && l.t !== '…').slice(0, limit) : real;
    return shown.map((l) => `<div class="dl ${l.t === '+' ? 'add' : l.t === '-' ? 'del' : l.t === '…' ? 'skip' : 'ctx'}">${l.t === '…' ? '⋯' : esc(l.t)} ${esc(l.s)}</div>`).join('');
  }

  function diffBody(V) {
    const cur = V.data.artifact.current_version;
    if (cur === 1) return '<div class="card"><div class="empty">This is the first version, so there is nothing to compare yet.</div></div>';
    const D = V.diff || { from: Math.max(1, cur - 1), to: cur, result: null };
    const opts = (sel) => Array.from({ length: cur }, (_, i) => i + 1).map((n) => `<option value="${n}" ${n === sel ? 'selected' : ''}>v${n}</option>`).join('');
    let out;
    if (D.error) out = `<div class="q-error">${esc(D.error)}</div>`;
    else if (D.from === D.to) out = '<div class="empty">Pick two different versions.</div>';
    else if (!D.result) out = '<div class="empty">Loading…</div>';
    else {
      const secs = D.result.sections.filter((s) => s.status !== 'same');
      out = secs.length ? secs.map((s) => `<div class="dsec"><div class="dhead"><b>${esc(s.heading)}</b><span class="status ${s.status === 'added' ? 'st-green' : s.status === 'removed' ? 'st-red' : 'st-amber'}">${esc(s.status)}</span></div>${diffLines(s.lines)}</div>`).join('')
        : '<div class="empty">These two versions are identical.</div>';
    }
    return `<div class="card"><div class="diff-pick"><label>Compare <select class="field mini" data-bind="diff-from">${opts(D.from)}</select></label>
      <label>with <select class="field mini" data-bind="diff-to">${opts(D.to)}</select></label></div>${out}</div>`;
  }

  function historyBody(V) {
    const a = V.data.artifact;
    const sel = V.version || a.current_version;
    const rows = (V.versions || []).map((v) => {
      const meta = [hhmm(v.created_at), v.session_label || (v.restored_from ? 'you' : ''), v.restored_from ? `restored from v${v.restored_from}` : ''].filter(Boolean).join(' · ');
      return `<button type="button" class="ver ${v.version === sel ? 'sel' : ''}" data-action="select-version" data-version="${v.version}" aria-pressed="${v.version === sel}">
        <span class="vn">v${v.version}</span>
        <span class="vmain"><span class="vtitle">${esc(v.summary || 'No summary')}${v.is_current ? '<span class="tagc current">CURRENT</span>' : ''}${v.approved ? '<span class="tagc approved">APPROVED</span>' : ''}</span>
          <span class="sub">${esc(meta)}</span></span></button>`;
    }).join('');
    let restore = '';
    const R = V.restore;
    if (R && R.version === sel && sel !== a.current_version) {
      const nextN = a.current_version + 1;
      const secs = R.diff ? R.diff.sections.filter((s) => s.status !== 'same') : [];
      const lines = secs.map((s) => `<div class="dsec"><div class="dhead"><b>${esc(s.heading)}</b></div>${diffLines(s.lines, 10)}</div>`).join('');
      restore = `<div class="card restore"><h2>Restore v${sel} as v${nextN}</h2>
        <div class="eyebrow-s">This undoes what changed after v${sel}</div>
        <div class="diffbox">${R.error ? esc(R.error) : lines || '<div class="empty">No visible differences.</div>'}</div>
        <div class="callout"><b>If code was already written for the newer versions,</b> restoring also gives Claude a task to revert it, so the code matches the document again. It appears on the Plan board.</div>
        <label for="restore-reason" class="eyebrow-s">Why roll back? Claude reads this so it doesn’t bring the change back</label>
        <textarea id="restore-reason" class="field" rows="2" data-bind="restore-reason" placeholder="e.g. Bulk send belongs in a separate batch service">${esc(R.reason)}</textarea>
        ${R.error && !R.diff ? '' : ''}
        <div class="actions"><button type="button" class="btn blue" data-action="restore" ${R.busy ? 'disabled' : ''}>${R.busy ? 'Restoring…' : `Restore v${sel} as v${nextN}`}</button>
          <span class="hint">Claude is told right away; no need to press Send.</span></div></div>`;
    }
    return `<div class="card nopad"><div class="vh-head"><h2>Version history</h2><span class="sub">Restoring never deletes anything: the old version is saved again as a new version on top.</span></div>${rows}</div>${restore}`;
  }

  function commentThreads(V) {
    const page = currentPage(V);
    const all = V.data.comments.filter((c) => (c.page || V.id) === page);
    const roots = all.filter((c) => !c.parent_id);
    if (!roots.length) return `<div class="hint">No comments yet. ${V.seq ? 'Click a numbered step to comment on it.' : V.data.format === 'html' ? 'Write one below; it goes on the whole page.' : 'Select any text in the file to start one.'}</div>`;
    const curV = V.data.version.version;
    return roots.map((c) => {
      const replies = all.filter((r) => r.parent_id === c.id);
      let status = 'Saved in Lantern · not sent to Claude';
      let cls = 'th-pending';
      if (c.status === 'resolved') { status = 'Resolved'; cls = 'th-resolved'; }
      else if (c.status === 'sent') { status = c.delivered ? 'Delivered to Claude' : 'Sent · waiting for Claude to pick it up'; cls = 'th-sent'; }
      const quote = c.anchor && c.anchor.type === 'quote' ? `<div class="cquote">“${esc(c.anchor.text)}”</div>`
        : c.anchor && c.anchor.type === 'step' ? `<div class="cquote">Step ${c.anchor.step + 1} · ${esc(c.anchor.label || c.anchor.api)}</div>`
          : '<div class="cquote whole">Whole page</div>';
      return `<div class="thread ${cls}" id="c-${esc(c.id)}">
        <div class="cmeta"><b>You</b>${c.version !== curV ? `<span class="sub">on v${c.version}</span>` : ''}<span class="sub">${ago(c.created_at)}</span></div>
        ${quote}<div class="cbody">${esc(c.body)}</div><div class="cstatus">${esc(status)}</div>
        ${replies.map((r) => `<div class="reply"><div class="cmeta"><b>Claude</b><span class="sub">replied · ${ago(r.created_at)}</span></div><div class="cbody">${esc(r.body)}</div></div>`).join('')}
      </div>`;
    }).join('');
  }

  function composer(V) {
    const a = V.data.artifact;
    const C = V.composer;
    if (V.data.version.version !== a.current_version) {
      return `<div class="hint">You’re reading v${V.data.version.version}. Comments go on the latest version, v${a.current_version}.
        <button type="button" class="link-btn" data-action="latest-version">Open v${a.current_version}</button></div>`;
    }
    const target = C.anchor && C.anchor.type === 'quote'
      ? `<div class="clabel">Comment on <mark class="qmark">“${esc(C.anchor.text.length > 140 ? C.anchor.text.slice(0, 139) + '…' : C.anchor.text)}”</mark>
          <button type="button" class="link-btn" data-action="clear-anchor">clear</button></div>`
      : C.anchor && C.anchor.type === 'step'
        ? `<div class="clabel">Comment on <mark class="qmark">step ${C.anchor.step + 1}: ${esc(C.anchor.label)}</mark>
          <button type="button" class="link-btn" data-action="clear-anchor">clear</button></div>`
        : V.seq ? '<div class="clabel">No step picked: this comment goes on the whole sequence</div>'
        : `<div class="clabel">${V.data.format === 'html' ? 'This comment goes on the whole page' : 'No text selected: this comment goes on the whole file'}</div>`;
    return `${target}
      <textarea id="comment-text" class="field" rows="3" data-bind="comment-text" placeholder="Goes to Claude’s inbox, pinned to the selected text">${esc(C.text)}</textarea>
      <button type="button" class="btn primary block" data-action="save-comment" ${C.busy || !C.text.trim() ? 'disabled' : ''}>${C.busy ? 'Saving…' : 'Save comment'}</button>
      ${C.error ? `<div class="q-error" role="alert">${esc(C.error)}</div>` : ''}
      <div class="hint">Saved in Lantern straight away. Send to Claude at the top sends every pending comment on this page.</div>`;
  }

  function viewerPage() {
    const V = S.viewer;
    if (!V) return '';
    const back = '<button type="button" class="btn small back" data-action="tab" data-tab="artifacts">← Artifacts</button>';
    if (V.loading) return `<div class="vbar">${back}</div><div class="empty">Loading…</div>`;
    if (V.error || !V.data) return `<div class="vbar">${back}</div><div class="card"><div class="empty">${esc(V.error || 'Could not load this file.')}</div></div>`;
    const a = V.data.artifact;
    const v = V.data.version;
    const n = pendingCount(V);
    if (V.seq) return sequencePage(V, back, n);
    const tabs = [['view', 'View'], ['history', `History (${V.versions ? V.versions.length : a.current_version})`], ['source', 'Source'], ['diff', 'Diff']]
      .map(([id, label]) => `<button type="button" class="vtab" role="tab" aria-selected="${V.tab === id}" data-action="viewer-tab" data-vtab="${id}">${label}</button>`).join('');
    const canApprove = v.version === a.current_version && a.approved_version !== a.current_version;
    const info = [`v${v.version}`, v.approved ? 'approved' : '', hhmm(v.created_at), v.session_label || (v.restored_from ? `restored from v${v.restored_from}` : '')]
      .filter(Boolean).join(' · ');
    const old = v.version !== a.current_version
      ? `<div class="banner-old">You’re reading v${v.version}, an older version. <button type="button" class="link-btn" data-action="latest-version">Back to v${a.current_version}</button></div>` : '';
    let main;
    if (V.tab === 'history') main = historyBody(V);
    else if (V.tab === 'source') main = `${old}${sourceBody(V)}`;
    else if (V.tab === 'diff') main = diffBody(V);
    else main = `${old}${headerCard(V)}${viewBody(V)}`;
    const sendLabel = V.sending ? 'Sending…' : `Send to Claude (${n})`;
    return `<div class="vbar">${back}
        <span class="vname mono">${esc(fileName(a.path))}</span>${statusPill(a.status)}<span class="sub">${esc(info)}</span>
        <span class="spacer"></span>
        <div class="vtabs" role="tablist">${tabs}</div>
        <button type="button" class="btn dark" data-action="send-page" ${n && !V.sending ? '' : 'disabled'} title="${n ? 'Send every pending comment to Claude as one to-do list' : 'No pending comments'}">${sendLabel}</button>
        ${canApprove ? `<button type="button" class="btn green" data-action="approve" ${V.approving ? 'disabled' : ''}>✓ Approve v${a.current_version}</button>` : ''}
      </div>
      ${V.banner ? `<div class="sent" role="status">${V.banner}</div>` : ''}
      <div class="vgrid"><div class="vmain-col">${main}</div>
        <aside class="card rail" aria-label="Comments"><h2>Comments</h2>${commentThreads(V)}<div class="composer">${composer(V)}</div></aside></div>`;
  }

  function sequencePage(V, back, n) {
    const a = V.data.artifact;
    const hit = SP.findApi(V.data.data, V.seq);
    const spec = `<a class="btn small back" href="#artifact/${esc(V.id)}" data-action="open-artifact">← ${esc(fileName(a.path))}</a>`;
    if (!hit) return `<div class="vbar">${spec}</div><div class="card"><div class="empty">No API called “${esc(V.seq)}” in this version of the spec.</div></div>`;
    const steps = hit.api.sequence.steps;
    const page = currentPage(V);
    const commented = new Set(V.data.comments.filter((c) => c.page === page && !c.parent_id && c.status !== 'resolved' && c.anchor && c.anchor.type === 'step').map((c) => c.anchor.step));
    const sel = V.composer.anchor && V.composer.anchor.type === 'step' ? V.composer.anchor.step : null;
    const list = steps.map((s, i) => `<button type="button" class="seq-row ${sel === i ? 'sel' : ''}" data-action="seq-step" data-step="${i}">
      <span class="seq-n ${commented.has(i) ? 'has' : ''}">${i + 1}</span><span>${esc(s.label)}</span><span class="sub">${esc(hit.api.sequence.participants[s.from])} → ${esc(hit.api.sequence.participants[s.to])} · ${esc(s.kind)}</span></button>`).join('');
    return `<div class="vbar">${spec}<span class="vname mono">${esc(hit.api.name)}</span><span class="sub">${esc(hit.api.method)} ${esc(hit.api.path)} · sequence</span>
        <span class="spacer"></span>
        <button type="button" class="btn dark" data-action="send-page" ${n && !V.sending ? '' : 'disabled'}>${V.sending ? 'Sending…' : `Send to Claude (${n})`}</button></div>
      ${V.banner ? `<div class="sent" role="status">${V.banner}</div>` : ''}
      <div class="vgrid"><div class="vmain-col"><div class="card seq-card"><div class="hint doc-hint">Click a numbered step to comment on it.</div>
        <div class="seq-scroll">${SP.sequenceSvg(hit.api, sel, commented)}</div></div>
        <div class="card nopad seq-list">${list}</div></div>
        <aside class="card rail" aria-label="Comments"><h2>Comments</h2>${commentThreads(V)}<div class="composer">${composer(V)}</div></aside></div>`;
  }

  // ---- actions -----------------------------------------------------------------

  async function sendPage() {
    const V = S.viewer;
    if (!V || V.sending) return;
    V.sending = true;
    render();
    try {
      const r = await api('POST', `/api/pages/${encodeURIComponent(currentPage(V))}/send`, {});
      const who = (r.artifact && r.artifact.session_label) || 'Claude';
      V.banner = `Sent <b>${r.sent} comment${r.sent > 1 ? 's' : ''}</b> to ${esc(who)} as one to-do list. It replies in each thread and republishes once.`;
      setTimeout(() => { if (S.viewer === V) { V.banner = null; render(); } }, 9000);
    } catch (err) { toast(err.message); }
    V.sending = false;
    await reload();
  }

  async function approve() {
    const V = S.viewer;
    if (!V || V.approving) return;
    V.approving = true;
    render();
    try {
      await api('POST', `/api/artifacts/${encodeURIComponent(V.id)}/approve`, {});
      V.banner = `Approved v${V.data.artifact.current_version}. Claude is told not to edit it; further changes start a new draft.`;
      setTimeout(() => { if (S.viewer === V) { V.banner = null; render(); } }, 9000);
    } catch (err) { toast(err.message); }
    V.approving = false;
    await reload();
  }

  async function saveComment() {
    const V = S.viewer;
    const C = V && V.composer;
    if (!C || C.busy || !C.text.trim()) return;
    C.busy = true;
    C.error = null;
    render();
    try {
      await api('POST', `/api/artifacts/${encodeURIComponent(V.id)}/comments`, {
        anchor: C.anchor || { type: 'frame' }, page: currentPage(V), body: C.text.trim(), version: V.data.artifact.current_version,
      });
      C.text = '';
      C.anchor = null;
    } catch (err) { C.error = err.message; }
    C.busy = false;
    await reload();
  }

  async function restore() {
    const V = S.viewer;
    const R = V && V.restore;
    if (!R || R.busy) return;
    R.busy = true;
    render();
    try {
      const r = await api('POST', `/api/artifacts/${encodeURIComponent(V.id)}/restore`, { version: R.version, reason: R.reason.trim() });
      V.version = null;
      V.restore = null;
      V.diff = null;
      V.banner = `Restored v${r.restored_from} as <b>v${r.version}</b>. Claude has the undo list and a revert task, and it’s on the Plan board.`;
      setTimeout(() => { if (S.viewer === V) { V.banner = null; render(); } }, 9000);
      await reload();
    } catch (err) {
      R.busy = false;
      R.error = err.message;
      toast(err.message);
      render();
    }
  }

  function onClick(action, el) {
    const V = S.viewer;
    switch (action) {
      case 'open-artifact': return 'navigate';
      case 'filter-artifacts': S.filter = el.dataset.cat; render(); return true;
      case 'viewer-tab':
        if (!V) return true;
        V.tab = el.dataset.vtab;
        render();
        if (V.tab === 'diff') loadDiff();
        if (V.tab === 'history') ensureHistory();
        return true;
      case 'select-version':
        if (!V) return true;
        V.version = Number(el.dataset.version) === V.data.artifact.current_version ? null : Number(el.dataset.version);
        reload().then(() => ensureHistory());
        return true;
      case 'latest-version':
        if (V) { V.version = null; V.restore = null; V.tab = 'view'; reload(); }
        return true;
      case 'send-page': sendPage(); return true;
      case 'approve': approve(); return true;
      case 'save-comment': saveComment(); return true;
      case 'clear-anchor': if (V) { V.composer.anchor = null; render(); } return true;
      case 'restore': restore(); return true;
      case 'seq-step': {
        if (!V || !V.seq) return true;
        const hit = SP.findApi(V.data.data, V.seq);
        const i = Number(el.dataset.step);
        const st = hit && hit.api.sequence.steps[i];
        if (!st) return true;
        V.composer.anchor = { type: 'step', api: V.seq, step: i, label: st.label };
        render();
        const ta = document.getElementById('comment-text');
        if (ta) ta.focus();
        return true;
      }
      default: return false;
    }
  }

  function onInput(el) {
    const V = S.viewer;
    const bind = el.dataset && el.dataset.bind;
    if (!V || !bind) return false;
    if (bind === 'comment-text') {
      const was = !!V.composer.text.trim();
      V.composer.text = el.value;
      if (was !== !!el.value.trim()) render();
      return true;
    }
    if (bind === 'restore-reason') { if (V.restore) V.restore.reason = el.value; return true; }
    return false;
  }

  function onChange(el) {
    const V = S.viewer;
    const bind = el.dataset && el.dataset.bind;
    if (!V || (bind !== 'diff-from' && bind !== 'diff-to')) return false;
    if (!V.diff) V.diff = { from: 1, to: V.data.artifact.current_version, result: null };
    V.diff[bind === 'diff-from' ? 'from' : 'to'] = Number(el.value);
    V.diff.result = null;
    loadDiff();
    return true;
  }

  // ---- live updates ------------------------------------------------------------

  function onEvent(msg) {
    const d = msg.data;
    const V = S.viewer;
    switch (msg.type) {
      case 'artifact.published':
      case 'artifact.updated':
        upsertRow(d);
        if (V && V.id === d.id && !V.loading) {
          if (msg.type === 'artifact.published' && V.data && d.current_version > V.data.artifact.current_version && !V.version) {
            toast(`${d.session_label || 'Claude'} published v${d.current_version} of ${fileName(d.path)}`);
          }
          reload();
          return false;
        }
        return true;
      case 'comment.created':
      case 'comment.updated':
      case 'comments.updated':
      case 'message.delivered':
        if (V && !V.loading && (msg.type === 'message.delivered' ? d.artifact_id === V.id : (d.artifact_id || '') === V.id)) { reload(); return false; }
        return false;
      default: return false;
    }
  }

  // ---- select-to-comment -----------------------------------------------------------

  let pop = null;
  let popText = '';

  function hidePop() {
    if (pop) pop.hidden = true;
  }

  function selectionInDoc() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const doc = document.getElementById('doc');
    const range = sel.getRangeAt(0);
    if (!doc || !doc.contains(range.commonAncestorContainer)) return null;
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    return text ? { text, range } : null;
  }

  function showPop() {
    const V = S.viewer;
    const hit = selectionInDoc();
    if (!hit || !V || !V.data || V.data.version.version !== V.data.artifact.current_version) { hidePop(); return; }
    popText = hit.text.slice(0, 1000);
    const r = hit.range.getBoundingClientRect();
    pop.hidden = false;
    pop.style.top = `${window.scrollY + r.top - pop.offsetHeight - 8}px`;
    pop.style.left = `${Math.max(8, window.scrollX + r.left)}px`;
  }

  function initSelection() {
    pop = document.createElement('div');
    pop.id = 'sel-pop';
    pop.hidden = true;
    pop.innerHTML = '<button type="button" data-pop="comment">Comment</button><button type="button" data-pop="close" aria-label="Dismiss">×</button>';
    document.body.appendChild(pop);
    // mousedown must not clear the selection before the click lands.
    pop.addEventListener('mousedown', (e) => e.preventDefault());
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pop]');
      if (!b) return;
      const V = S.viewer;
      if (b.dataset.pop === 'comment' && V && popText) {
        V.composer.anchor = { type: 'quote', text: popText };
        window.getSelection().removeAllRanges();
        hidePop();
        render();
        const ta = document.getElementById('comment-text');
        if (ta) { ta.focus(); ta.scrollIntoView({ block: 'nearest' }); }
      } else {
        window.getSelection().removeAllRanges();
        hidePop();
      }
    });
    document.addEventListener('mouseup', () => setTimeout(showPop, 0));
    document.addEventListener('keyup', (e) => { if (e.key === 'Shift' || e.key.startsWith('Arrow')) showPop(); });
    document.addEventListener('selectionchange', () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) { hidePop(); ctx.flushRender(); }
    });
  }

  // True while the user is selecting text in the document, so a re-render does not wipe it.
  const holdRender = () => !!selectionInDoc();

  // Wraps text that already has comments in <mark>, after each render.
  function highlight() {
    const V = S.viewer;
    const doc = document.getElementById('doc');
    if (!V || !V.data || !doc || V.tab !== 'view') return;
    const quotes = V.data.comments.filter((c) => !c.parent_id && c.status !== 'resolved' && c.anchor && c.anchor.type === 'quote');
    for (const c of quotes) markQuote(doc, c);
  }

  function markQuote(root, c) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const map = [];
    let buf = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const t = node.data;
      for (let i = 0; i < t.length; i++) {
        const ch = /\s/.test(t[i]) ? ' ' : t[i];
        if (ch === ' ' && (buf.endsWith(' ') || buf === '')) continue;
        buf += ch;
        map.push([node, i]);
      }
    }
    const want = c.anchor.text.replace(/\s+/g, ' ').trim();
    const at = buf.indexOf(want);
    if (at < 0 || !want) return;
    const spans = new Map();
    for (let k = at; k < at + want.length; k++) {
      const [node, i] = map[k];
      const s = spans.get(node) || [i, i];
      s[0] = Math.min(s[0], i);
      s[1] = Math.max(s[1], i);
      spans.set(node, s);
    }
    for (const [node, [from, to]] of [...spans.entries()].reverse()) {
      const range = document.createRange();
      range.setStart(node, from);
      range.setEnd(node, to + 1);
      const mark = document.createElement('mark');
      mark.className = 'cmark';
      mark.dataset.comment = c.id;
      mark.title = 'Has a comment';
      try { range.surroundContents(mark); } catch { /* crosses an element: skip this fragment */ }
    }
  }

  return {
    setList, count, needsReview, overviewCard, listPage, viewerPage, open, onClick, onInput, onChange, onEvent,
    initSelection, holdRender, highlight, hidePop,
    get viewerId() { return S.viewer && S.viewer.id; },
    get viewerSeq() { return (S.viewer && S.viewer.seq) || null; },
    S,
    close() { S.viewer = null; },
  };
};
