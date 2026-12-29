/* Memory Atlas — Notion-Styled Atlas Explorer Client (Vanilla ES, 0 CDNs) */
(() => {
  'use strict';

  const CLUSTER_COLORS = {
    architecture: '#5645d4',
    search: '#0075de',
    privacy: '#dd5b00',
    mcp: '#2a9d99',
    ecosystem: '#1aae39',
    planning: '#a02e6d',
    journal: '#7b3ff2',
    vault: '#e03131',
  };

  const state = {
    scope: 'work',
    view: 'explorer',
    sourceType: 'all',
    tag: '',
    query: '',
    scrub: true,
    auditDecision: '',
    selectedChunkId: null,
    meta: null,
    overview: null,
    results: [],
    graphZoom: 1,
    selectedNodeId: null,
    toastTimer: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function highlightText(text, terms) {
    let out = esc(text);
    const cleaned = (terms || []).filter((t) => t && t.length >= 2).slice(0, 6);
    if (!cleaned.length) return out;
    const escapedTerms = cleaned.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(${escapedTerms.join('|')})`, 'gi');
    out = out.replace(re, '<mark>$1</mark>');
    return out;
  }

  function showToast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function renderScopeSwitcher() {
    const wrap = $('#scope-switcher');
    const scopes = state.meta?.scopes || ['public', 'project', 'work', 'personal', 'restricted'];
    wrap.innerHTML = scopes.map((scope, idx) => `
      <button type="button" class="scope-option ${state.scope === scope ? 'active' : ''}" data-scope="${scope}" role="radio" aria-checked="${state.scope === scope}">
        <span class="scope-option-left">
          <span class="scope-dot dot-${scope}"></span>
          <span>${esc(scope)}</span>
        </span>
        <span class="scope-rank">L${idx}</span>
      </button>
    `).join('');

    wrap.querySelectorAll('.scope-option').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.scope = btn.dataset.scope;
        state.selectedChunkId = null;
        state.selectedNodeId = null;
        refreshAll();
      });
    });

    const banner = $('#active-scope-banner');
    banner.className = `scope-badge scope-${state.scope}`;
    banner.textContent = state.scope;
  }

  function renderSourceFilters() {
    const byType = state.overview?.stats?.byType || {};
    const total = state.overview?.stats?.chunks || 0;
    const items = [
      { id: 'all', label: 'All sources', count: total },
      { id: 'markdown', label: 'Markdown', count: byType.markdown || 0 },
      { id: 'git', label: 'Git logs', count: byType.git || 0 },
      { id: 'code', label: 'Code', count: byType.code || 0 },
      { id: 'transcript', label: 'Transcripts', count: byType.transcript || 0 },
    ];
    const el = $('#source-filters');
    el.innerHTML = items.map((item) => `
      <button type="button" class="filter-item ${state.sourceType === item.id ? 'active' : ''}" data-type="${item.id}">
        <span>${esc(item.label)}</span>
        <span class="nav-count">${item.count}</span>
      </button>
    `).join('');
    el.querySelectorAll('.filter-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.sourceType = btn.dataset.type;
        loadSearch();
        if (state.view === 'timeline') loadTimeline();
        renderSourceFilters();
      });
    });
  }

  function formatEditorialBody(text, isCode) {
    let out = esc(text);
    if (isCode) return out;
    out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    return out;
  }

  function renderTags() {
    const tags = (state.overview?.stats?.tags || []).slice(0, 10);
    const el = $('#tag-cloud');
    el.innerHTML = tags.map((t) => `
      <button type="button" class="tag-chip ${state.tag === t.name ? 'active' : ''}" data-tag="${esc(t.name)}">#${esc(t.name)}</button>
    `).join('');
    el.querySelectorAll('.tag-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tag = state.tag === btn.dataset.tag ? '' : btn.dataset.tag;
        renderTags();
        loadSearch();
      });
    });
    $('#clear-tag-btn').classList.toggle('hidden', !state.tag);
  }

  function renderStats() {
    const st = state.overview?.stats;
    if (!st) return;
    $('#hidden-pill').textContent = `${st.hiddenSources} hidden`;
    $('#nav-count-docs').textContent = st.sources;
    $('#nav-count-audit').textContent = st.auditCount || 0;

    const scrubLabel = state.scrub ? 'enabled' : 'paused (local view)';
    $('#callout-text').innerHTML = `Ceiling <strong>${esc(state.scope)}</strong> · <strong>${st.hiddenSources}</strong> higher-scope docs hidden · Scrubber <strong>${scrubLabel}</strong>.`;

    $('#stat-strip').innerHTML = `
      <div class="stat-card tint-sky">
        <div class="stat-value">${st.sources}</div>
        <div class="stat-label">Visible Sources</div>
      </div>
      <div class="stat-card tint-mint">
        <div class="stat-value">${st.chunks}</div>
        <div class="stat-label">Indexed Chunks</div>
      </div>
      <div class="stat-card tint-lavender">
        <div class="stat-value">${st.backlinks}</div>
        <div class="stat-label">Backlinks</div>
      </div>
      <div class="stat-card tint-peach">
        <div class="stat-value">${st.hiddenSources}</div>
        <div class="stat-label">Hidden Above Scope</div>
      </div>
      <div class="stat-card tint-rose">
        <div class="stat-value">${st.redactionCountVisible}</div>
        <div class="stat-label">Redactions Tracked</div>
      </div>
    `;
  }

  async function loadOverview() {
    state.overview = await api(`/api/overview?scope=${encodeURIComponent(state.scope)}`);
    renderStats();
    renderSourceFilters();
    renderTags();
  }

  async function loadSearch() {
    const params = new URLSearchParams({
      scope: state.scope,
      q: state.query,
      scrub: state.scrub ? '1' : '0',
      limit: '30',
    });
    if (state.sourceType && state.sourceType !== 'all') params.set('type', state.sourceType);
    if (state.tag) params.set('tag', state.tag);

    const data = await api(`/api/search?${params.toString()}`);
    state.results = data.results || [];
    const summary = state.query
      ? `${state.results.length} matches for "${state.query}"`
      : `${state.results.length} chunks in ${state.scope} scope`;
    $('#results-summary').textContent = summary;
    $('#results-meta').textContent = data.redactionsApplied > 0
      ? `${data.redactionsApplied} secret(s) scrubbed`
      : 'BM25 + Recency + Tag boost';

    const list = $('#results-list');
    if (!state.results.length) {
      list.innerHTML = `<div class="reader-empty">No accessible chunks match this query within <strong>${esc(state.scope)}</strong> scope.</div>`;
      $('#reader-pane').innerHTML = `<div class="reader-empty">Try broadening your query or elevating the privacy scope switcher on the left.</div>`;
      return;
    }

    if (!state.selectedChunkId || !state.results.some((r) => r.chunk.id === state.selectedChunkId)) {
      state.selectedChunkId = state.results[0].chunk.id;
    }

    list.innerHTML = state.results.map((item) => {
      const c = item.chunk;
      const isActive = c.id === state.selectedChunkId;
      return `
        <div class="result-card ${isActive ? 'active' : ''}" data-chunk-id="${esc(c.id)}">
          <div class="result-top">
            <span class="type-badge type-${esc(c.sourceType)}">${esc(c.sourceType)}</span>
            <span class="scope-badge scope-${esc(c.scope)}">${esc(c.scope)}</span>
            ${c.totalRedactions > 0 ? `<span class="redact-badge">${c.totalRedactions} scrubbed</span>` : ''}
            <span class="result-score">${item.score.toFixed(2)}</span>
          </div>
          <h3 class="result-title">${highlightText(c.title, item.matchedTerms)}</h3>
          <div class="result-heading">${esc(c.heading)} · ${esc(String(c.date).slice(0, 10))}</div>
          <p class="result-snippet">${highlightText(item.snippet, item.matchedTerms)}</p>
        </div>
      `;
    }).join('');

    list.querySelectorAll('.result-card').forEach((card) => {
      card.addEventListener('click', () => {
        state.selectedChunkId = card.dataset.chunkId;
        list.querySelectorAll('.result-card').forEach((el) => el.classList.toggle('active', el === card));
        loadChunk(state.selectedChunkId);
      });
    });

    await loadChunk(state.selectedChunkId);
  }

  async function loadChunk(chunkId) {
    if (!chunkId) return;
    const pane = $('#reader-pane');
    try {
      const data = await api(`/api/chunks/${encodeURIComponent(chunkId)}?scope=${encodeURIComponent(state.scope)}&scrub=${state.scrub ? '1' : '0'}`);
      const c = data.chunk;
      const redactionSummary = c.totalRedactions > 0
        ? c.redactions.map((r) => `${r.type}×${r.count}`).join(', ')
        : (c.redactionCount > 0 && !state.scrub ? `${c.redactionCount} unmasked (local)` : 'None detected');

      const outHtml = data.outlinks.length
        ? data.outlinks.map((l) => `<button type="button" class="backlink-chip" data-open-chunk="${esc(l.firstChunkId)}">→ ${esc(l.title)}</button>`).join('')
        : '<span class="panel-sub">None in scope</span>';

      const backHtml = data.backlinks.length
        ? data.backlinks.map((l) => `<button type="button" class="backlink-chip" data-open-chunk="${esc(l.firstChunkId)}">← ${esc(l.title)}</button>`).join('')
        : '<span class="panel-sub">None in scope</span>';

      pane.innerHTML = `
        <div class="reader-top-bar">
          <div class="reader-badges">
            <span class="type-badge type-${esc(c.sourceType)}">${esc(c.sourceType)}</span>
            <span class="scope-badge scope-${esc(c.scope)}">${esc(c.scope)}</span>
            ${c.totalRedactions > 0 ? `<span class="redact-badge">Scrubbed: ${c.totalRedactions}</span>` : ''}
          </div>
          <div class="reader-actions">
            <button type="button" class="btn btn-secondary btn-sm" id="copy-citation-btn">Copy citation</button>
            <button type="button" class="btn btn-secondary btn-sm" id="copy-text-btn">Copy text</button>
          </div>
        </div>
        <h2 class="reader-title">${esc(c.title)}</h2>
        <p class="reader-subtitle">${esc(c.heading)}</p>
        <div class="prop-grid">
          <div class="prop-row"><span class="prop-key">Date</span><span class="prop-val mono">${esc(String(c.date).slice(0, 10))}</span></div>
          <div class="prop-row"><span class="prop-key">Cluster</span><span class="prop-val">${esc(c.cluster)}</span></div>
          <div class="prop-row"><span class="prop-key">Chunk ID</span><span class="prop-val mono">${esc(c.id)}</span></div>
          <div class="prop-row"><span class="prop-key">Redactions</span><span class="prop-val">${esc(redactionSummary)}</span></div>
          <div class="prop-row"><span class="prop-key">File</span><span class="prop-val mono">${esc(c.filename)}</span></div>
          <div class="prop-row"><span class="prop-key">Tags</span><span class="prop-val">${(c.tags || []).map((t) => `#${esc(t)}`).join(' ') || '—'}</span></div>
        </div>
        <div class="reader-body ${c.sourceType === 'code' || c.sourceType === 'git' ? 'is-code' : ''}">${formatEditorialBody(c.text, c.sourceType === 'code' || c.sourceType === 'git')}</div>
        <div class="reader-links-section">
          <div class="links-row"><span class="links-label">Outlinks</span>${outHtml}</div>
          <div class="links-row"><span class="links-label">Backlinks</span>${backHtml}</div>
        </div>
        <div class="citation-box">${esc(data.citation)}</div>
      `;

      pane.querySelector('#copy-citation-btn').addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(data.citation); } catch {}
        showToast('Citation copied to clipboard.');
      });
      pane.querySelector('#copy-text-btn').addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(c.text); } catch {}
        showToast('Chunk text copied.');
      });
      pane.querySelectorAll('[data-open-chunk]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.openChunk;
          if (!id) return;
          state.selectedChunkId = id;
          loadChunk(id);
        });
      });
    } catch (err) {
      pane.innerHTML = `<div class="reader-empty">${esc(err.message)}</div>`;
    }
  }

  async function loadTimeline() {
    const params = new URLSearchParams({
      scope: state.scope,
      scrub: state.scrub ? '1' : '0',
      limit: '60',
    });
    if (state.sourceType !== 'all') params.set('type', state.sourceType);
    const data = await api(`/api/timeline?${params.toString()}`);
    $('#timeline-meta').textContent = `${data.entries.length} entries · ${data.hiddenCount} hidden above ${state.scope}`;

    const byDay = new Map();
    for (const entry of data.entries) {
      if (!byDay.has(entry.day)) byDay.set(entry.day, []);
      byDay.get(entry.day).push(entry);
    }

    const feed = $('#timeline-feed');
    feed.innerHTML = Array.from(byDay.entries()).map(([day, items]) => `
      <div class="timeline-day">
        <div class="timeline-date">${esc(day)}</div>
        <div class="timeline-items">
          ${items.map((item) => `
            <div class="timeline-card" data-chunk-id="${esc(item.id)}">
              <div class="result-top">
                <span class="type-badge type-${esc(item.sourceType)}">${esc(item.sourceType)}</span>
                <span class="scope-badge scope-${esc(item.scope)}">${esc(item.scope)}</span>
                ${item.redactionCount > 0 ? `<span class="redact-badge">${item.redactionCount} scrubbed</span>` : ''}
              </div>
              <h3 class="result-title">${esc(item.title)} · ${esc(item.heading)}</h3>
              <p class="result-snippet">${esc(item.snippet)}</p>
            </div>
          `).join('')}
        </div>
      </div>
    `).join('') || '<div class="reader-empty">No timeline entries in current scope.</div>';

    feed.querySelectorAll('.timeline-card').forEach((card) => {
      card.addEventListener('click', () => {
        state.selectedChunkId = card.dataset.chunkId;
        switchView('explorer');
        loadChunk(state.selectedChunkId);
      });
    });
  }

  async function loadGraph() {
    const data = await api(`/api/graph?scope=${encodeURIComponent(state.scope)}`);
    $('#graph-meta').textContent = `${data.nodes.length} nodes · ${data.edges.length} links · ${data.hiddenNodes} hidden`;

    const svg = $('#graph-svg');
    const W = 920;
    const H = 520;
    const cx = W / 2;
    const cy = H / 2;

    // Deterministic radial cluster placement + lightweight repulsion so labels never overlap
    const clusters = data.clusters.map((c) => c.name);
    const pos = new Map();
    const clusterCenters = new Map();
    clusters.forEach((name, idx) => {
      const angle = (Math.PI * 2 * idx) / Math.max(1, clusters.length) - Math.PI / 2;
      const dist = clusters.length === 1 ? 0 : 185;
      clusterCenters.set(name, {
        x: cx + Math.cos(angle) * dist * 1.45,
        y: cy + Math.sin(angle) * dist * 0.92,
      });
    });

    const grouped = new Map();
    for (const node of data.nodes) {
      if (!grouped.has(node.cluster)) grouped.set(node.cluster, []);
      grouped.get(node.cluster).push(node);
    }
    for (const [cluster, nodes] of grouped.entries()) {
      const center = clusterCenters.get(cluster) || { x: cx, y: cy };
      nodes.forEach((node, idx) => {
        const a = (Math.PI * 2 * idx) / Math.max(1, nodes.length) + 0.5;
        const r = nodes.length === 1 ? 0 : 72 + Math.min(34, nodes.length * 10);
        pos.set(node.id, {
          x: Math.max(92, Math.min(W - 92, center.x + Math.cos(a) * r * 1.25)),
          y: Math.max(52, Math.min(H - 84, center.y + Math.sin(a) * r * 0.8)),
        });
      });
    }

    // Elliptical repulsion pass to keep horizontal node labels cleanly separated
    const nodeList = data.nodes;
    for (let iter = 0; iter < 120; iter += 1) {
      for (let i = 0; i < nodeList.length; i += 1) {
        for (let j = i + 1; j < nodeList.length; j += 1) {
          const pi = pos.get(nodeList[i].id);
          const pj = pos.get(nodeList[j].id);
          const dx = pj.x - pi.x || 0.5;
          const dy = pj.y - pi.y || 0.5;
          const minX = 148;
          const minY = 58;
          const nx = dx / minX;
          const ny = dy / minY;
          const dist = Math.hypot(nx, ny);
          if (dist < 1 && dist > 0.0001) {
            const push = (1 - dist) * 0.45;
            const px = (nx / dist) * minX * push * 0.5;
            const py = (ny / dist) * minY * push * 0.5;
            pi.x -= px;
            pi.y -= py;
            pj.x += px;
            pj.y += py;
          }
        }
      }
      for (const n of nodeList) {
        const p = pos.get(n.id);
        p.x = Math.max(96, Math.min(W - 96, p.x));
        p.y = Math.max(44, Math.min(H - 84, p.y));
      }
    }

    const viewW = W / state.graphZoom;
    const viewH = H / state.graphZoom;
    svg.setAttribute('viewBox', `${(W - viewW) / 2} ${(H - viewH) / 2} ${viewW} ${viewH}`);

    const edgesHtml = data.edges.map((e) => {
      const a = pos.get(e.sourceId);
      const b = pos.get(e.targetId);
      if (!a || !b) return '';
      const active = state.selectedNodeId && (e.sourceId === state.selectedNodeId || e.targetId === state.selectedNodeId);
      const stroke = active ? '#5645d4' : '#c8c4be';
      const opacity = state.selectedNodeId ? (active ? 0.95 : 0.2) : 0.72;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2 - 14;
      return `<path d="M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${active ? 2.2 : 1.3}" stroke-opacity="${opacity}"/>`;
    }).join('');

    const nodesHtml = data.nodes.map((node) => {
      const p = pos.get(node.id);
      const color = CLUSTER_COLORS[node.cluster] || '#5645d4';
      const radius = 11 + Math.min(10, node.degree * 2.2);
      const isSelected = node.id === state.selectedNodeId;
      const shortTitle = node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title;
      return `
        <g class="graph-node" data-node-id="${esc(node.id)}" style="cursor:pointer">
          ${isSelected ? `<circle cx="${p.x}" cy="${p.y}" r="${radius + 6}" fill="none" stroke="${color}" stroke-width="2" stroke-opacity="0.5"/>` : ''}
          <circle cx="${p.x}" cy="${p.y}" r="${radius}" fill="${color}" fill-opacity="0.92" stroke="#ffffff" stroke-width="2"/>
          <text x="${p.x}" y="${p.y + radius + 14}" text-anchor="middle" font-size="11.5" font-weight="600" fill="currentColor">${esc(shortTitle)}</text>
        </g>
      `;
    }).join('');

    svg.innerHTML = `<g>${edgesHtml}${nodesHtml}</g>`;
    $('#graph-legend').innerHTML = data.clusters.map((c) => `
      <span class="legend-item">
        <span class="legend-swatch" style="background:${CLUSTER_COLORS[c.name] || '#5645d4'}"></span>
        <span>${esc(c.name)} (${c.count})</span>
      </span>
    `).join('');

    svg.querySelectorAll('.graph-node').forEach((g) => {
      g.addEventListener('click', () => {
        const node = data.nodes.find((n) => n.id === g.dataset.nodeId);
        state.selectedNodeId = node.id;
        loadGraph();
        renderInspector(node, data);
      });
    });

    if (state.selectedNodeId) {
      const selected = data.nodes.find((n) => n.id === state.selectedNodeId);
      if (selected) renderInspector(selected, data);
    }
  }

  function renderInspector(node, graphData) {
    const related = graphData.edges
      .filter((e) => e.sourceId === node.id || e.targetId === node.id)
      .map((e) => {
        const otherId = e.sourceId === node.id ? e.targetId : e.sourceId;
        const other = graphData.nodes.find((n) => n.id === otherId);
        return other ? { other, dir: e.sourceId === node.id ? '→' : '←' } : null;
      })
      .filter(Boolean);

    $('#graph-inspector').innerHTML = `
      <div class="reader-badges" style="margin-bottom:8px">
        <span class="type-badge type-${esc(node.sourceType)}">${esc(node.sourceType)}</span>
        <span class="scope-badge scope-${esc(node.scope)}">${esc(node.scope)}</span>
      </div>
      <h3 class="inspector-title">${esc(node.title)}</h3>
      <p class="muted-copy" style="margin-bottom:12px">Cluster: <strong>${esc(node.cluster)}</strong> · ${node.chunkCount} chunk(s) · ${node.degree} link(s)</p>
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:14px">
        ${related.map((r) => `<button type="button" class="backlink-chip" style="text-align:left" data-open-chunk="${esc(r.other.firstChunkId)}">${r.dir} ${esc(r.other.title)}</button>`).join('') || '<span class="panel-sub">No linked neighbors in scope.</span>'}
      </div>
      <button type="button" class="btn btn-primary btn-sm" id="inspector-open-btn" style="width:100%">Open in Atlas Reader</button>
    `;

    $('#inspector-open-btn').addEventListener('click', () => {
      state.selectedChunkId = node.firstChunkId;
      switchView('explorer');
      loadChunk(node.firstChunkId);
    });
    $('#graph-inspector').querySelectorAll('[data-open-chunk]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedChunkId = btn.dataset.openChunk;
        switchView('explorer');
        loadChunk(btn.dataset.openChunk);
      });
    });
  }

  function populateMcpControls() {
    const tokenSel = $('#mcp-token');
    tokenSel.innerHTML = (state.meta?.tokens || []).map((t) => `
      <option value="${esc(t.id)}">${esc(t.name)} (${esc(t.scope)}${t.allowRestricted ? ', vault' : ''})</option>
    `).join('');
    tokenSel.value = 'tok-project-coder';

    const toolSel = $('#mcp-tool');
    toolSel.innerHTML = (state.meta?.tools || []).map((t) => `
      <option value="${esc(t.name)}">${esc(t.name)}</option>
    `).join('');

    applyMcpPreset('safe-search');
  }

  function applyMcpPreset(preset) {
    const tokenSel = $('#mcp-token');
    const toolSel = $('#mcp-tool');
    const argsEl = $('#mcp-args');
    if (preset === 'safe-search') {
      tokenSel.value = 'tok-project-coder';
      toolSel.value = 'memory_search';
      argsEl.value = JSON.stringify({ query: '"privacy scope" BM25', limit: 5 }, null, 2);
    } else if (preset === 'escalation-deny') {
      tokenSel.value = 'tok-project-coder';
      toolSel.value = 'memory_search';
      argsEl.value = JSON.stringify({ query: 'year-end reflection', scope: 'personal' }, null, 2);
    } else if (preset === 'restricted-scrub') {
      tokenSel.value = 'tok-vault-admin';
      toolSel.value = 'memory_search';
      argsEl.value = JSON.stringify({ query: 'key rotation runbook', limit: 3 }, null, 2);
    } else if (preset === 'scoped-stats') {
      tokenSel.value = 'tok-work-assistant';
      toolSel.value = 'memory_stats';
      argsEl.value = JSON.stringify({}, null, 2);
    } else if (preset === 'list-sources') {
      tokenSel.value = 'tok-public-reader';
      toolSel.value = 'memory_list_sources';
      argsEl.value = JSON.stringify({}, null, 2);
    }
  }

  async function runMcpSimulation() {
    let args = {};
    try {
      args = JSON.parse($('#mcp-args').value || '{}');
    } catch {
      showToast('Invalid JSON in MCP arguments.');
      return;
    }
    const token = $('#mcp-token').value;
    const tool = $('#mcp-tool').value;
    const rpc = {
      jsonrpc: '2.0',
      id: Date.now() % 100000,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    };
    try {
      const data = await api('/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, rpc }),
      });
      $('#mcp-response').textContent = JSON.stringify(data.response, null, 2);
      const pill = $('#mcp-status-pill');
      const decision = data.audit?.decision || 'allow';
      pill.textContent = decision.toUpperCase();
      pill.className = decision === 'deny' ? 'decision-deny' : 'decision-allow';
      $('#mcp-telemetry').textContent = `${data.caller.maxScope} · ${data.audit?.resultCount || 0} results · ${data.audit?.redactionsApplied || 0} redacted · ${data.audit?.durationMs || 0}ms`;
      await loadOverview();
    } catch (err) {
      $('#mcp-response').textContent = JSON.stringify({ error: err.message }, null, 2);
    }
  }

  async function loadAudit() {
    const url = `/api/audit?limit=80${state.auditDecision ? `&decision=${encodeURIComponent(state.auditDecision)}` : ''}`;
    const data = await api(url);
    const tbody = $('#audit-tbody');
    tbody.innerHTML = (data.entries || []).map((e) => `
      <tr>
        <td style="font-family:var(--font-mono);font-size:11.5px;white-space:nowrap">${esc(String(e.timestamp).slice(11, 19))}</td>
        <td>${esc(e.client)}</td>
        <td style="font-family:var(--font-mono);font-size:12px">${esc(e.tool)}</td>
        <td><span class="scope-badge scope-${esc(e.callerScope)}">${esc(e.callerScope)}</span> → <span class="scope-badge scope-${esc(e.requestedScope)}">${esc(e.requestedScope)}</span></td>
        <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(e.target || '—')}</td>
        <td><span class="${e.decision === 'deny' ? 'decision-deny' : 'decision-allow'}">${esc(e.decision)}</span></td>
        <td>${e.resultCount}</td>
        <td>${e.redactionsApplied}</td>
      </tr>
    `).join('') || '<tr><td colspan="8" style="text-align:center;color:var(--steel);padding:24px">No audit entries matching this filter.</td></tr>';
  }

  async function submitIngest() {
    const text = $('#ingest-text').value.trim();
    if (!text) {
      showToast('Enter some note content first.');
      return;
    }
    const payload = {
      title: $('#ingest-title').value.trim() || undefined,
      filename: $('#ingest-filename').value.trim() || undefined,
      sourceType: $('#ingest-type').value,
      scope: $('#ingest-scope').value,
      tags: $('#ingest-tags').value,
      text,
    };
    try {
      const res = await api('/api/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const note = res.deduplicated
        ? `Already indexed (content hash match): ${res.source.id}`
        : `Indexed ${res.chunkCount} chunk(s) into scope "${res.source.scope}"${res.source.hasSecrets ? ' · secrets detected & flagged!' : ''}`;
      $('#ingest-feedback').textContent = note;
      showToast(note);
      $('#ingest-text').value = '';
      $('#ingest-title').value = '';
      $('#ingest-tags').value = '';
      await refreshAll();
    } catch (err) {
      $('#ingest-feedback').textContent = err.message;
    }
  }

  function switchView(view) {
    state.view = view;
    $$('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === view));
    $$('.view').forEach((sec) => sec.classList.toggle('active', sec.id === `view-${view}`));
    if (view === 'timeline') loadTimeline();
    if (view === 'graph') loadGraph();
    if (view === 'audit') loadAudit();
  }

  async function refreshAll() {
    renderScopeSwitcher();
    await loadOverview();
    await loadSearch();
    if (state.view === 'timeline') await loadTimeline();
    if (state.view === 'graph') await loadGraph();
    if (state.view === 'audit') await loadAudit();
  }

  function wireEvents() {
    $$('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    $('#btn-open-ingest').addEventListener('click', () => switchView('ingest'));

    let searchTimer = null;
    $('#search-input').addEventListener('input', (ev) => {
      state.query = ev.target.value;
      $('#search-clear').classList.toggle('hidden', !state.query);
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (state.view !== 'explorer') switchView('explorer');
        loadSearch();
      }, 120);
    });

    $('#search-clear').addEventListener('click', () => {
      state.query = '';
      $('#search-input').value = '';
      $('#search-clear').classList.add('hidden');
      loadSearch();
    });

    $('#clear-tag-btn').addEventListener('click', () => {
      state.tag = '';
      renderTags();
      loadSearch();
    });

    $('#scrub-toggle').addEventListener('change', (ev) => {
      state.scrub = ev.target.checked;
      renderStats();
      loadSearch();
      if (state.view === 'timeline') loadTimeline();
    });

    $('#theme-toggle').addEventListener('click', () => {
      const root = document.documentElement;
      const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      localStorage.setItem('memory-atlas-theme', next);
    });

    $('#graph-zoom-in').addEventListener('click', () => {
      state.graphZoom = Math.min(2.2, Number((state.graphZoom + 0.2).toFixed(2)));
      loadGraph();
    });
    $('#graph-zoom-out').addEventListener('click', () => {
      state.graphZoom = Math.max(0.65, Number((state.graphZoom - 0.2).toFixed(2)));
      loadGraph();
    });
    $('#graph-zoom-reset').addEventListener('click', () => {
      state.graphZoom = 1;
      loadGraph();
    });

    $$('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => applyMcpPreset(btn.dataset.preset));
    });
    $('#mcp-run-btn').addEventListener('click', runMcpSimulation);

    $$('#audit-filter .pill-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.auditDecision = btn.dataset.decision;
        $$('#audit-filter .pill-tab').forEach((b) => b.classList.toggle('active', b === btn));
        loadAudit();
      });
    });

    $('#ingest-submit').addEventListener('click', submitIngest);

    document.addEventListener('keydown', (ev) => {
      if (ev.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        ev.preventDefault();
        $('#search-input').focus();
      }
    });
  }

  async function init() {
    const savedTheme = localStorage.getItem('memory-atlas-theme');
    if (savedTheme === 'dark' || savedTheme === 'light') {
      document.documentElement.setAttribute('data-theme', savedTheme);
    }
    wireEvents();
    state.meta = await api('/api/meta');
    populateMcpControls();
    await refreshAll();
  }

  init().catch((err) => {
    console.error(err);
    showToast(`Failed to initialize: ${err.message}`);
  });
})();
