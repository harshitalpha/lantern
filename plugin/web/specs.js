'use strict';
// Lantern dashboard, v2: the structured views for templated documents: the API
// spec (groups, JSON in/out, errors), its per-API sequence diagram, and the
// data-schema ER diagram. Everything is drawn from the `data` Claude published
// through the template; nothing here is sample content.

window.LanternSpecs = function create(ctx) {
  const { esc } = ctx;

  const METHOD_COLOR = { GET: '#1D6B36', POST: '#2F4AC0', PUT: '#B45309', PATCH: '#6D3FD6', DELETE: '#B91C1C' };

  const json = (v) => esc(JSON.stringify(v, null, 2));
  const pageKey = (id, api) => `${id}/sequence/${api}`;
  const seqHash = (id, api) => `#artifact/${id}/sequence/${encodeURIComponent(api)}`;

  // ---- API spec ----------------------------------------------------------------

  function findApi(data, name) {
    for (const g of (data && data.groups) || []) {
      for (const a of g.apis || []) if (a.name === name) return { api: a, group: g.name };
    }
    return null;
  }

  function apiSpec(artifactId, data, comments) {
    const groups = (data && data.groups) || [];
    if (!groups.length) return '';
    const count = (api) => comments.filter((c) => c.status !== 'resolved' && !c.parent_id && c.page === pageKey(artifactId, api)).length;
    return groups.map((g) => `<section class="card spec-group"><div class="eyebrow">${esc(g.name)}</div>
      ${(g.apis || []).map((a) => {
    const n = count(a.name);
    const errs = (a.errors || []).map((e) => `<tr><td class="mono">${esc(e.status)}</td><td>${esc(e.when)}</td></tr>`).join('');
    return `<article class="api" id="api-${esc(a.name)}">
          <div class="api-head"><span class="method" style="background:${METHOD_COLOR[a.method] || '#6B6F7A'}">${esc(a.method)}</span>
            <span class="api-path mono">${esc(a.path)}</span><b>${esc(a.name)}</b><span class="spacer"></span>
            <a class="btn small" href="${esc(seqHash(artifactId, a.name))}" data-action="open-artifact">Sequence${n ? ` · ${n} comment${n > 1 ? 's' : ''}` : ''}</a></div>
          <div class="api-io"><div><span class="eyebrow-s">Input</span><pre class="source">${json(a.input)}</pre></div>
            <div><span class="eyebrow-s">Output</span><pre class="source">${json(a.output)}</pre></div></div>
          ${errs ? `<table class="errs"><thead><tr><th>Status</th><th>When</th></tr></thead><tbody>${errs}</tbody></table>` : ''}
        </article>`;
  }).join('')}</section>`).join('');
  }

  // ---- sequence diagram ----------------------------------------------------------

  const COL = 170;
  const ROW = 46;
  const TOP = 64;

  function sequenceSvg(api, selected, commented) {
    const seq = api.sequence || { participants: [], steps: [] };
    const parts = seq.participants;
    const w = Math.max(360, parts.length * COL + 20);
    const h = TOP + seq.steps.length * ROW + 30;
    const x = (i) => 10 + COL / 2 + i * COL;
    const head = parts.map((p, i) => `<rect x="${x(i) - 70}" y="8" width="140" height="34" rx="8" fill="#16181D"/>
      <text x="${x(i)}" y="29" text-anchor="middle" fill="#fff" font-size="13" font-weight="600">${esc(p.length > 18 ? p.slice(0, 17) + '…' : p)}</text>
      <line x1="${x(i)}" y1="42" x2="${x(i)}" y2="${h - 10}" stroke="#C9CCD4" stroke-dasharray="4 4"/>`).join('');
    const steps = seq.steps.map((s, i) => {
      const y = TOP + i * ROW;
      const a = x(s.from);
      const b = x(s.to);
      const on = selected === i;
      const ring = on ? '#2F4AC0' : commented.has(i) ? '#B45309' : '#16181D';
      const dash = s.kind === 'return' || s.kind === 'async' ? 'stroke-dasharray="6 4"' : '';
      let shape;
      let lx;
      if (s.kind === 'note') {
        shape = `<rect x="${a - 95}" y="${y - 16}" width="190" height="30" rx="4" fill="#FDF3E7" stroke="#B45309"/>`;
        lx = a;
      } else if (s.from === s.to) {
        shape = `<path d="M${a} ${y - 10} h34 v22 h-34" fill="none" stroke="#16181D" stroke-width="1.6" marker-end="url(#ah)" ${dash}/>`;
        lx = a + 44;
      } else {
        shape = `<line x1="${a}" y1="${y}" x2="${b}" y2="${y}" stroke="#16181D" stroke-width="1.6" marker-end="url(#ah)" ${dash}/>`;
        lx = (a + b) / 2;
      }
      const label = esc(s.label.length > 38 ? s.label.slice(0, 37) + '…' : s.label);
      const anchor = s.from === s.to && s.kind !== 'note' ? 'start' : 'middle';
      const ly = s.kind === 'note' ? y + 4 : y - 8;
      const num = Math.min(a, b) - (s.kind === 'note' ? 95 : 0) - 16;
      return `<g class="seq-step ${on ? 'sel' : ''}" data-action="seq-step" data-step="${i}" tabindex="0" role="button" aria-label="Step ${i + 1}: ${esc(s.label)}">
        <rect x="${Math.min(a, b) - 30}" y="${y - 24}" width="${Math.abs(b - a) + 60}" height="${ROW - 4}" fill="${on ? '#EEF1FD' : 'transparent'}" opacity="0.9"/>
        ${shape}<text x="${lx}" y="${ly}" text-anchor="${anchor}" font-size="12" fill="#16181D">${label}</text>
        <circle cx="${num}" cy="${y}" r="10" fill="#fff" stroke="${ring}" stroke-width="2"/>
        <text x="${num}" y="${y + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="${ring}">${i + 1}</text></g>`;
    }).join('');
    return `<svg class="seq" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Sequence diagram for ${esc(api.name)}">
      <defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#16181D"/></marker></defs>
      ${head}${steps}</svg>`;
  }

  // ---- ER diagram ------------------------------------------------------------------

  const BOX_W = 210;
  const FIELD_H = 20;

  function erDiagram(data) {
    const ents = (data && data.entities) || [];
    if (!ents.length) return '';
    const cols = Math.min(3, ents.length);
    const pos = new Map();
    const rowH = [];
    ents.forEach((e, i) => {
      const r = Math.floor(i / cols);
      rowH[r] = Math.max(rowH[r] || 0, 34 + e.fields.length * FIELD_H);
    });
    ents.forEach((e, i) => {
      const r = Math.floor(i / cols);
      const y = 20 + rowH.slice(0, r).reduce((a, b) => a + b + 50, 0);
      pos.set(e.name, { x: 20 + (i % cols) * (BOX_W + 90), y, h: 34 + e.fields.length * FIELD_H });
    });
    const W = 40 + cols * (BOX_W + 90) - 90;
    const H = 40 + rowH.reduce((a, b) => a + b + 50, -50);
    const KIND = { one_to_one: ['1', '1'], one_to_many: ['1', 'N'], many_to_many: ['N', 'N'] };
    const rels = ((data && data.relations) || []).map((r) => {
      const a = pos.get(r.from);
      const b = pos.get(r.to);
      if (!a || !b) return '';
      const ax = a.x + BOX_W / 2; const ay = a.y + a.h / 2;
      const bx = b.x + BOX_W / 2; const by = b.y + b.h / 2;
      const [l, rr] = KIND[r.kind] || ['', ''];
      const mid = (p, q, t) => p + (q - p) * t;
      return `<line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke="#6B6F7A" stroke-width="1.5"/>
        <text x="${mid(ax, bx, 0.18)}" y="${mid(ay, by, 0.18) - 4}" font-size="12" font-weight="700" fill="#16181D">${l}</text>
        <text x="${mid(ax, bx, 0.82)}" y="${mid(ay, by, 0.82) - 4}" font-size="12" font-weight="700" fill="#16181D">${rr}</text>`;
    }).join('');
    const boxes = ents.map((e) => {
      const p = pos.get(e.name);
      const rows = e.fields.map((f, i) => `<text x="${p.x + 10}" y="${p.y + 34 + i * FIELD_H + 14}" font-size="12" fill="#16181D">${f.key ? '🔑 ' : ''}${esc(f.name)}</text>
        <text x="${p.x + BOX_W - 10}" y="${p.y + 34 + i * FIELD_H + 14}" text-anchor="end" font-size="11" fill="#6B6F7A" class="mono">${esc(f.type)}${f.index ? ' · idx' : ''}</text>`).join('');
      return `<g><rect x="${p.x}" y="${p.y}" width="${BOX_W}" height="${p.h}" rx="8" fill="#fff" stroke="#16181D" stroke-width="1.5"/>
        <rect x="${p.x}" y="${p.y}" width="${BOX_W}" height="28" rx="8" fill="#16181D"/><rect x="${p.x}" y="${p.y + 20}" width="${BOX_W}" height="8" fill="#16181D"/>
        <text x="${p.x + 10}" y="${p.y + 19}" font-size="13" font-weight="700" fill="#fff">${esc(e.name)}</text>${rows}</g>`;
    }).join('');
    return `<div class="card er-card"><div class="eyebrow">Entity diagram</div><div class="er-scroll">
      <svg class="er" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Entity relationship diagram">${rels}${boxes}</svg></div></div>`;
  }

  return { findApi, apiSpec, sequenceSvg, erDiagram, pageKey, seqHash };
};
