/**
 * memory-atlas v3.0 — Zero-CDN Interactive HTML Memory Timeline/Graph Report Exporter
 *
 * Strictly privacy-scoped and offline:
 * - Enforces callerScope / allowRestricted before embedding any node or chunk.
 * - Scrubs all secrets/PII with applyPolicyToText before serialization.
 * - Strict CSP (`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;`).
 * - Zero external fonts, scripts, stylesheets, or network requests.
 */

import { canAccess, normalizeScope } from './privacy.js';
import { applyPolicyToText, compilePrivacyPolicy, planPrune } from './policy_pruner.js';
import { analyzeMemoryHealth } from './detector.js';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function exportMemoryReportHtml(lake, opts = {}) {
  const callerScope = normalizeScope(opts.callerScope || 'project');
  if (!callerScope) {
    throw new Error('Default-deny: valid callerScope is required to export HTML report.');
  }
  const allowRestricted = Boolean(opts.allowRestricted);
  const theme = opts.theme === 'dark' ? 'dark' : 'light';
  const policy = compilePrivacyPolicy(opts.policy);
  const title = opts.title || 'Memory Atlas — Offline Memory Report';

  const stats = lake.stats({ callerScope, allowRestricted });
  const graphRaw = lake.graph({ callerScope, allowRestricted });
  const timelineRaw = lake.timeline({
    callerScope,
    allowRestricted,
    scrub: true,
    limit: 120,
  });
  const health = analyzeMemoryHealth(lake, {
    callerScope,
    allowRestricted,
    duplicateThreshold: opts.duplicateThreshold ?? 0.72,
    contradictionOverlap: opts.contradictionOverlap ?? 0.22,
  });
  const prunePlan = planPrune(lake, {
    callerScope,
    allowRestricted,
    policy,
    now: opts.now ?? Date.now(),
  });

  // Always redact titles/snippets embedded into standalone HTML artifact
  const visibleSources = Array.from(lake.sources.values())
    .filter((s) => canAccess(callerScope, s.scope, { allowRestricted }));
  const visibleIds = new Set(visibleSources.map((s) => s.id));

  const tagEdges = [];
  const existing = new Set(graphRaw.edges.map((e) => `${e.sourceId}->${e.targetId}`));
  for (let i = 0; i < visibleSources.length; i += 1) {
    for (let j = i + 1; j < visibleSources.length; j += 1) {
      const a = visibleSources[i];
      const b = visibleSources[j];
      const key = `${a.id}->${b.id}`;
      const rev = `${b.id}->${a.id}`;
      if (existing.has(key) || existing.has(rev)) continue;
      const setA = new Set((a.tags || []).map((t) => String(t).toLowerCase()));
      const shared = (b.tags || []).map((t) => String(t).toLowerCase()).filter((t) => setA.has(t));
      if (shared.length > 0) {
        existing.add(key);
        tagEdges.push({ sourceId: a.id, targetId: b.id, kind: 'tag', label: `#${shared[0]}` });
      }
    }
  }

  let totalRedactions = timelineRaw.redactionsApplied || 0;
  const nodes = graphRaw.nodes
    .filter((n) => visibleIds.has(n.id))
    .map((n) => {
      const safeTitle = applyPolicyToText(n.title, policy);
      totalRedactions += safeTitle.totalRedactions;
      return {
        id: n.id,
        title: safeTitle.text,
        sourceType: n.sourceType,
        scope: n.scope,
        cluster: n.cluster,
        date: String(n.date || '').slice(0, 10),
        chunkCount: n.chunkCount,
        degree: n.degree,
        tags: n.tags || [],
      };
    });

  const edges = [
    ...graphRaw.edges.map((e) => ({ sourceId: e.sourceId, targetId: e.targetId, kind: 'wikilink', label: e.label || 'link' })),
    ...tagEdges,
  ];

  const timeline = timelineRaw.entries.map((entry) => {
    const safeTitle = applyPolicyToText(entry.title, policy);
    const safeHeading = applyPolicyToText(entry.heading, policy);
    const safeSnippet = applyPolicyToText(entry.snippet, policy);
    totalRedactions += safeTitle.totalRedactions + safeHeading.totalRedactions + safeSnippet.totalRedactions;
    return {
      ...entry,
      title: safeTitle.text,
      heading: safeHeading.text,
      snippet: safeSnippet.text,
      redactionCount: (entry.redactionCount || 0) + safeSnippet.totalRedactions,
    };
  });

  const payload = {
    meta: {
      version: '3.2.0',
      title,
      scope: callerScope,
      generatedAt: new Date().toISOString(),
      totalRedactionsApplied: totalRedactions,
    },
    stats: {
      sources: stats.sources,
      chunks: stats.chunks,
      backlinks: stats.backlinks,
      hiddenSources: stats.hiddenSources,
      byType: stats.byType,
      byScope: stats.byScope,
      topTags: (stats.tags || []).slice(0, 12),
      lastDelta: stats.lastDelta || null,
    },
    graph: { nodes, edges, clusters: graphRaw.clusters },
    timeline,
    health: {
      summary: health.summary,
      contradictions: health.contradictions,
      duplicateGroups: health.duplicateGroups,
      duplicates: health.duplicates,
      clusters: health.clusters,
    },
    prunePlan: {
      evaluated: prunePlan.evaluated,
      keepCount: prunePlan.keepCount,
      pruneCount: prunePlan.pruneCount,
      minDecayScore: prunePlan.minDecayScore,
      reasonCounts: prunePlan.reasonCounts,
      pruneCandidates: prunePlan.pruneCandidates.slice(0, 40),
    },
  };

  return `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #fbfbfa; --surface: #ffffff; --surface-soft: #f6f5f4;
      --border: #e5e3df; --border-strong: #c8c4be;
      --ink: #1a1a1a; --charcoal: #37352f; --muted: #787671;
      --primary: #5645d4; --blue: #0075de; --green: #1aae39; --orange: #dd5b00; --rose: #c9435c;
      --tint-mint: #e8f5ee; --tint-sky: #e7f1fb; --tint-peach: #fdf0e4; --tint-lav: #f1ecf9; --tint-rose: #fbe9ec;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", Helvetica, Arial, sans-serif;
    }
    [data-theme="dark"] {
      --bg: #111622; --surface: #171e2e; --surface-soft: #1d2538;
      --border: #2a344c; --border-strong: #3b4866;
      --ink: #f4f5f7; --charcoal: #dbe0ec; --muted: #8f9bb3;
      --tint-mint: #163324; --tint-sky: #172b42; --tint-peach: #382519; --tint-lav: #2a2142; --tint-rose: #381e2c;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--ink); line-height: 1.5; }
    header { position: sticky; top: 0; z-index: 10; background: var(--surface); border-bottom: 1px solid var(--border); padding: 14px 24px; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
    .brand { display: flex; align-items: center; gap: 10px; }
    .logo { width: 28px; height: 28px; border-radius: 7px; background: var(--primary); color: #fff; font-weight: 700; display: grid; place-items: center; font-size: 14px; }
    h1 { margin: 0; font-size: 17px; font-weight: 600; letter-spacing: -0.2px; }
    .sub { font-size: 12px; color: var(--muted); font-family: var(--mono); }
    .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
    button { font: inherit; cursor: pointer; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--charcoal); padding: 6px 12px; font-size: 13px; font-weight: 500; }
    button.active { background: var(--primary); color: #fff; border-color: var(--primary); }
    button:hover:not(.active) { background: var(--surface-soft); }
    main { max-width: 1240px; margin: 0 auto; padding: 22px 24px 48px; }
    .panel { display: none; }
    .panel.active { display: block; }
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .stat { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .stat .val { font-size: 26px; font-weight: 700; letter-spacing: -0.5px; }
    .stat .lbl { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 16px; }
    @media (max-width: 860px) { .two-col { grid-template-columns: 1fr; } .graph-grid { grid-template-columns: 1fr !important; } }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; margin-bottom: 14px; }
    .card h2 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; font-family: var(--mono); }
    .s-public { background: var(--tint-mint); color: var(--green); }
    .s-project { background: var(--tint-sky); color: var(--blue); }
    .s-work { background: var(--tint-peach); color: var(--orange); }
    .s-personal { background: var(--tint-lav); color: var(--primary); }
    .s-restricted { background: var(--tint-rose); color: var(--rose); }
    .sev-high { background: var(--tint-rose); color: var(--rose); }
    .sev-medium { background: var(--tint-peach); color: var(--orange); }
    .filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; align-items: center; }
    input[type="search"], select { border: 1px solid var(--border-strong); background: var(--surface); color: var(--ink); border-radius: 8px; padding: 7px 10px; font: inherit; font-size: 13px; }
    input[type="search"] { min-width: 240px; }
    .tl-item { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--primary); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; }
    .tl-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 4px; }
    .tl-title { font-weight: 600; font-size: 14px; }
    .tl-meta { font-size: 11.5px; color: var(--muted); font-family: var(--mono); }
    .tl-snippet { font-size: 13px; color: var(--charcoal); margin: 4px 0 0; }
    .graph-grid { display: grid; grid-template-columns: 1fr 290px; gap: 14px; }
    #graph-svg { width: 100%; height: 520px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; display: block; }
    .node-circle { cursor: pointer; transition: opacity 120ms ease; }
    .empty { color: var(--muted); font-size: 13px; padding: 16px 0; }
    .bar-row { display: flex; align-items: center; gap: 10px; margin: 7px 0; font-size: 12.5px; }
    .bar-label { width: 88px; font-family: var(--mono); color: var(--muted); }
    .bar-track { flex: 1; height: 10px; background: var(--surface-soft); border-radius: 999px; overflow: hidden; }
    .bar-fill { height: 100%; border-radius: 999px; background: var(--primary); }
    .bar-count { width: 32px; text-align: right; font-family: var(--mono); }
    footer { text-align: center; font-size: 12px; color: var(--muted); margin-top: 24px; font-family: var(--mono); }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="logo">M</div>
      <div>
        <h1>${escapeHtml(title)}</h1>
        <div class="sub">scope=${escapeHtml(callerScope)} · offline · 0 external CDNs · redacted=${totalRedactions}</div>
      </div>
    </div>
    <div class="tabs">
      <button class="tab-btn active" data-tab="overview">Overview</button>
      <button class="tab-btn" data-tab="timeline">Timeline</button>
      <button class="tab-btn" data-tab="graph">Knowledge Graph</button>
      <button class="tab-btn" data-tab="health">Conflicts &amp; Duplicates</button>
      <button id="theme-toggle" type="button">Theme</button>
    </div>
  </header>

  <main>
    <section id="tab-overview" class="panel active"></section>
    <section id="tab-timeline" class="panel">
      <div class="filters">
        <input type="search" id="tl-search" placeholder="Filter timeline entries...">
        <select id="tl-scope"><option value="all">All visible scopes</option></select>
        <select id="tl-type"><option value="all">All types</option><option value="markdown">markdown</option><option value="git">git</option><option value="code">code</option><option value="transcript">transcript</option></select>
        <span id="tl-count" class="sub"></span>
      </div>
      <div id="tl-list"></div>
    </section>
    <section id="tab-graph" class="panel">
      <div class="filters">
        <span class="sub">Click a node to inspect connections · solid = [[wikilink]], dashed = shared #tag</span>
        <button id="graph-toggle-tags" type="button">Hide tag edges</button>
      </div>
      <div class="graph-grid">
        <svg id="graph-svg" viewBox="0 0 920 560" role="img" aria-label="Interactive Memory Knowledge Graph"></svg>
        <aside class="card" id="graph-inspector">
          <h2>Node Inspector</h2>
          <p class="empty">Select any node on the graph to view tags, scope, and connected documents.</p>
        </aside>
      </div>
    </section>
    <section id="tab-health" class="panel"></section>
    <footer>Memory Atlas v3.2.0 · Generated offline at ${escapeHtml(payload.meta.generatedAt)} · Zero external requests · <a href="./chunks.jsonl" style="color:inherit;text-decoration:underline">Chunks JSONL</a> · <a href="./vault-index.md" style="color:inherit;text-decoration:underline">Vault MOC</a> · <a href="./knowledge-graph.svg" style="color:inherit;text-decoration:underline">Graph SVG</a> · <a href="https://github.com/meat-daemon-404/memory-atlas#readme" style="color:inherit;text-decoration:underline">GitHub README</a></footer>
  </main>

  <script id="atlas-data" type="application/json">${safeJsonForScript(payload)}</script>
  <script>
  (function () {
    'use strict';
    var DATA = JSON.parse(document.getElementById('atlas-data').textContent);
    var showTagEdges = true;
    var selectedNodeId = null;

    function esc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function scopeColor(scope) {
      var map = { public: '#1aae39', project: '#0075de', work: '#dd5b00', personal: '#5645d4', restricted: '#c9435c' };
      return map[scope] || '#5645d4';
    }

    function renderOverview() {
      var st = DATA.stats;
      var h = DATA.health.summary;
      var p = DATA.prunePlan;
      var root = document.getElementById('tab-overview');

      var scopeMax = Math.max(1, Math.max.apply(null, Object.values(st.byScope || {}).concat([1])));
      var typeMax = Math.max(1, Math.max.apply(null, Object.values(st.byType || {}).concat([1])));

      var scopeBars = Object.entries(st.byScope || {}).map(function (kv) {
        var pct = Math.round((kv[1] / scopeMax) * 100);
        return '<div class="bar-row"><span class="bar-label">' + esc(kv[0]) + '</span><div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;background:' + scopeColor(kv[0]) + '"></div></div><span class="bar-count">' + kv[1] + '</span></div>';
      }).join('');

      var typeBars = Object.entries(st.byType || {}).map(function (kv) {
        var pct = Math.round((kv[1] / typeMax) * 100);
        return '<div class="bar-row"><span class="bar-label">' + esc(kv[0]) + '</span><div class="bar-track"><div class="bar-fill" style="width:' + pct + '%"></div></div><span class="bar-count">' + kv[1] + '</span></div>';
      }).join('');

      var clusterRows = (DATA.health.clusters || []).slice(0, 8).map(function (c) {
        return '<div class="bar-row"><span class="bar-label" style="width:130px">' + esc(c.label) + '</span><div class="bar-track"><div class="bar-fill" style="width:' + Math.min(100, c.memberCount * 18) + '%;background:#2a9d99"></div></div><span class="bar-count">' + c.memberCount + '</span></div>';
      }).join('') || '<div class="empty">No clusters yet.</div>';

      root.innerHTML =
        '<div class="stats-grid">' +
          '<div class="stat"><div class="val">' + st.sources + '</div><div class="lbl">Visible Sources</div></div>' +
          '<div class="stat"><div class="val">' + st.chunks + '</div><div class="lbl">Visible Chunks</div></div>' +
          '<div class="stat"><div class="val">' + st.backlinks + '</div><div class="lbl">Wikilink Edges</div></div>' +
          '<div class="stat"><div class="val">' + h.contradictions + '</div><div class="lbl">Contradictions</div></div>' +
          '<div class="stat"><div class="val">' + h.duplicateGroups + '</div><div class="lbl">Duplicate Groups</div></div>' +
          '<div class="stat"><div class="val">' + p.pruneCount + '</div><div class="lbl">Prune Candidates</div></div>' +
        '</div>' +
        '<div class="two-col">' +
          '<div class="card"><h2>Distribution by Privacy Scope</h2>' + scopeBars + '</div>' +
          '<div class="card"><h2>Distribution by Source Type</h2>' + typeBars + '</div>' +
        '</div>' +
        '<div class="two-col">' +
          '<div class="card"><h2>Memory Clusters</h2>' + clusterRows + '</div>' +
          '<div class="card"><h2>Retention &amp; Privacy Summary</h2>' +
            '<p class="tl-snippet">Ceiling scope: <span class="badge s-' + esc(DATA.meta.scope) + '">' + esc(DATA.meta.scope) + '</span> · Hidden above ceiling: <strong>' + st.hiddenSources + '</strong> source(s).</p>' +
            '<p class="tl-snippet">Policy redactions applied during export: <strong>' + DATA.meta.totalRedactionsApplied + '</strong>.</p>' +
            '<p class="tl-snippet">Prune plan (dry-run, minDecay=' + p.minDecayScore + '): keep <strong>' + p.keepCount + '</strong> / candidate <strong>' + p.pruneCount + '</strong> (TTL=' + (p.reasonCounts.TTL_EXPIRED || 0) + ', Decay=' + (p.reasonCounts.DECAY_BELOW_THRESHOLD || 0) + ', BlockedTag=' + (p.reasonCounts.BLOCKED_TAG || 0) + ').</p>' +
            (st.lastDelta
              ? '<p class="tl-snippet">Delta index (' + esc(st.lastDelta.mode || 'delta') + '): +' + (st.lastDelta.addedFiles || 0) + ' / ~' + (st.lastDelta.modifiedFiles || 0) + ' / -' + (st.lastDelta.deletedFiles || 0) + ' / skipped <strong>' + (st.lastDelta.skippedFiles || 0) + '</strong> (' + Math.round((st.lastDelta.skipRatio || 0) * 100) + '% skip, ' + (st.lastDelta.durationMs || 0) + 'ms).</p>'
              : '<p class="tl-snippet">Delta index: run <code>ingest --delta</code> to record SHA-256 skip/reuse telemetry.</p>') +
          '</div>' +
        '</div>';
    }

    function populateScopeFilter() {
      var sel = document.getElementById('tl-scope');
      var scopes = Array.from(new Set(DATA.timeline.map(function (t) { return t.scope; }))).sort();
      scopes.forEach(function (s) {
        var opt = document.createElement('option');
        opt.value = s;
        opt.textContent = s;
        sel.appendChild(opt);
      });
    }

    function renderTimeline() {
      var q = (document.getElementById('tl-search').value || '').trim().toLowerCase();
      var sc = document.getElementById('tl-scope').value;
      var tp = document.getElementById('tl-type').value;
      var items = DATA.timeline.filter(function (e) {
        if (sc !== 'all' && e.scope !== sc) return false;
        if (tp !== 'all' && e.sourceType !== tp) return false;
        if (q) {
          var hay = (e.title + ' ' + e.heading + ' ' + e.snippet + ' ' + (e.tags || []).join(' ')).toLowerCase();
          if (hay.indexOf(q) === -1) return false;
        }
        return true;
      });
      document.getElementById('tl-count').textContent = items.length + ' / ' + DATA.timeline.length + ' entries';
      var list = document.getElementById('tl-list');
      if (!items.length) {
        list.innerHTML = '<div class="empty">No timeline entries match the current filter.</div>';
        return;
      }
      list.innerHTML = items.map(function (e) {
        return '<article class="tl-item" style="border-left-color:' + scopeColor(e.scope) + '">' +
          '<div class="tl-head">' +
            '<div><span class="tl-title">' + esc(e.title) + '</span> <span class="tl-meta">· ' + esc(e.heading) + '</span></div>' +
            '<div><span class="badge s-' + esc(e.scope) + '">' + esc(e.scope) + '</span> <span class="tl-meta">' + esc(e.sourceType) + ' · ' + esc(e.day) + '</span></div>' +
          '</div>' +
          '<p class="tl-snippet">' + esc(e.snippet) + '</p>' +
        '</article>';
      }).join('');
    }

    function layoutGraph(nodes) {
      var W = 920, H = 560, cx = W / 2, cy = H / 2;
      var groups = {};
      nodes.forEach(function (n) {
        var key = n.cluster || 'general';
        if (!groups[key]) groups[key] = [];
        groups[key].push(n);
      });
      var keys = Object.keys(groups).sort();
      var pos = {};
      keys.forEach(function (k, cIdx) {
        var angle = (cIdx / Math.max(1, keys.length)) * Math.PI * 2 - Math.PI / 2;
        var gcx = keys.length === 1 ? cx : cx + Math.cos(angle) * 230;
        var gcy = keys.length === 1 ? cy : cy + Math.sin(angle) * 160;
        var arr = groups[k];
        arr.forEach(function (n, idx) {
          var a = (idx / Math.max(1, arr.length)) * Math.PI * 2;
          var r = arr.length === 1 ? 0 : 62 + arr.length * 8;
          pos[n.id] = { x: gcx + Math.cos(a) * r, y: gcy + Math.sin(a) * r };
        });
      });
      for (var iter = 0; iter < 50; iter++) {
        for (var i = 0; i < nodes.length; i++) {
          for (var j = i + 1; j < nodes.length; j++) {
            var a = pos[nodes[i].id], b = pos[nodes[j].id];
            var dx = b.x - a.x, dy = b.y - a.y;
            var dist = Math.hypot(dx, dy) || 0.01;
            if (dist < 118) {
              var push = (118 - dist) * 0.25;
              a.x -= (dx / dist) * push; a.y -= (dy / dist) * push;
              b.x += (dx / dist) * push; b.y += (dy / dist) * push;
            }
          }
        }
        nodes.forEach(function (n) {
          pos[n.id].x = Math.max(84, Math.min(W - 84, pos[n.id].x));
          pos[n.id].y = Math.max(46, Math.min(H - 54, pos[n.id].y));
        });
      }
      return pos;
    }

    function renderGraph() {
      var svg = document.getElementById('graph-svg');
      var nodes = DATA.graph.nodes || [];
      var edges = (DATA.graph.edges || []).filter(function (e) { return showTagEdges || e.kind === 'wikilink'; });
      var pos = layoutGraph(nodes);
      var out = [];

      edges.forEach(function (e) {
        var a = pos[e.sourceId], b = pos[e.targetId];
        if (!a || !b) return;
        var active = selectedNodeId && (e.sourceId === selectedNodeId || e.targetId === selectedNodeId);
        var op = selectedNodeId ? (active ? 0.92 : 0.14) : (e.kind === 'wikilink' ? 0.7 : 0.35);
        var stroke = e.kind === 'wikilink' ? '#0075de' : '#9b9a97';
        var dash = e.kind === 'tag' ? ' stroke-dasharray="4 4"' : '';
        out.push('<line x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) + '" x2="' + b.x.toFixed(1) + '" y2="' + b.y.toFixed(1) + '" stroke="' + stroke + '" stroke-opacity="' + op + '" stroke-width="' + (active ? 2.4 : 1.4) + '"' + dash + '/>');
      });

      nodes.forEach(function (n) {
        var p = pos[n.id];
        var r = Math.min(20, 10 + (n.degree || 0) * 1.8);
        var label = n.title.length > 22 ? n.title.slice(0, 21) + '…' : n.title;
        var col = scopeColor(n.scope);
        var isSel = selectedNodeId === n.id;
        out.push('<g class="node-circle" data-id="' + esc(n.id) + '">' +
          (isSel ? '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + (r + 5) + '" fill="none" stroke="' + col + '" stroke-width="2" stroke-opacity="0.55"/>' : '') +
          '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + r.toFixed(1) + '" fill="' + col + '" stroke="#ffffff" stroke-width="2"/>' +
          '<text x="' + p.x.toFixed(1) + '" y="' + (p.y + r + 14).toFixed(1) + '" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">' + esc(label) + '</text>' +
        '</g>');
      });

      svg.innerHTML = out.join('');
      svg.style.color = document.documentElement.getAttribute('data-theme') === 'dark' ? '#e5e7eb' : '#37352f';

      svg.querySelectorAll('.node-circle').forEach(function (el) {
        el.addEventListener('click', function () {
          selectedNodeId = el.getAttribute('data-id');
          renderGraph();
          var node = nodes.find(function (x) { return x.id === selectedNodeId; });
          if (!node) return;
          var neighbors = edges.filter(function (e) { return e.sourceId === node.id || e.targetId === node.id; }).map(function (e) {
            var oid = e.sourceId === node.id ? e.targetId : e.sourceId;
            var other = nodes.find(function (x) { return x.id === oid; });
            return other ? '<li>' + esc(e.kind === 'wikilink' ? '↔ ' : '# ') + esc(other.title) + '</li>' : '';
          }).join('');
          document.getElementById('graph-inspector').innerHTML =
            '<span class="badge s-' + esc(node.scope) + '">' + esc(node.scope) + '</span> ' +
            '<span class="tl-meta">' + esc(node.sourceType) + ' · ' + esc(node.date) + '</span>' +
            '<h2 style="margin-top:8px">' + esc(node.title) + '</h2>' +
            '<p class="tl-meta">Cluster: ' + esc(node.cluster) + ' · Chunks: ' + node.chunkCount + '</p>' +
            '<p class="tl-meta">Tags: ' + esc((node.tags || []).map(function (t) { return '#' + t; }).join(' ') || 'none') + '</p>' +
            '<h2 style="margin-top:12px">Connected (' + (edges.filter(function (e) { return e.sourceId === node.id || e.targetId === node.id; }).length) + ')</h2>' +
            '<ul style="padding-left:18px;font-size:13px;margin:4px 0 0">' + (neighbors || '<li>No visible connections</li>') + '</ul>';
        });
      });
    }

    function renderHealth() {
      var h = DATA.health;
      var root = document.getElementById('tab-health');
      var conflictsHtml = (h.contradictions || []).map(function (c) {
        return '<div class="card">' +
          '<div class="tl-head"><span class="tl-title">' + esc(c.kind) + ' · ' + esc(c.rule) + '</span><span class="badge sev-' + esc(c.severity) + '">' + esc(c.severity) + ' · ' + c.confidence + '</span></div>' +
          '<p class="tl-snippet"><strong>Evidence:</strong> ' + esc(c.evidence) + '</p>' +
          '<p class="tl-meta" style="margin-top:6px">A: ' + esc(c.chunkA.title) + ' (' + esc(c.chunkA.scope) + ') vs B: ' + esc(c.chunkB.title) + ' (' + esc(c.chunkB.scope) + ')</p>' +
          '<p class="tl-snippet">' + esc(c.resolutionHint) + '</p>' +
        '</div>';
      }).join('') || '<div class="card"><div class="empty">No contradictions detected within this scope.</div></div>';

      var dupsHtml = (h.duplicateGroups || []).map(function (g) {
        return '<div class="card">' +
          '<div class="tl-head"><span class="tl-title">Canonical: ' + esc(g.canonicalTitle) + '</span><span class="badge s-project">' + g.count + ' chunks</span></div>' +
          '<p class="tl-meta">Members: ' + esc(g.members.map(function (m) { return m.id + ' (' + m.title + ')'; }).join(', ')) + '</p>' +
        '</div>';
      }).join('') || '<div class="card"><div class="empty">No exact or near-duplicate groups detected within this scope.</div></div>';

      var pruneHtml = (DATA.prunePlan.pruneCandidates || []).map(function (c) {
        return '<div class="tl-item"><div class="tl-head"><span class="tl-title">' + esc(c.title) + ' · ' + esc(c.heading) + '</span><span class="badge s-' + esc(c.scope) + '">' + esc(c.reasons.join(', ')) + '</span></div>' +
          '<div class="tl-meta">age=' + c.ageDays + 'd · decay=' + c.decayScore + ' · ttl=' + (c.ttlDays == null ? 'none' : c.ttlDays + 'd') + '</div></div>';
      }).join('') || '<div class="card"><div class="empty">No TTL/decay prune candidates right now.</div></div>';

      root.innerHTML =
        '<h2 style="margin:0 0 10px">Contradictions (' + (h.contradictions || []).length + ')</h2>' + conflictsHtml +
        '<h2 style="margin:18px 0 10px">Duplicate Groups (' + (h.duplicateGroups || []).length + ')</h2>' + dupsHtml +
        '<h2 style="margin:18px 0 10px">TTL / Decay Prune Candidates (' + (DATA.prunePlan.pruneCount || 0) + ')</h2>' + pruneHtml;
    }

    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
        document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
        btn.classList.add('active');
        document.getElementById('tab-' + btn.getAttribute('data-tab')).classList.add('active');
        if (btn.getAttribute('data-tab') === 'graph') renderGraph();
      });
    });

    document.getElementById('theme-toggle').addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-theme');
      document.documentElement.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
      renderGraph();
    });

    document.getElementById('graph-toggle-tags').addEventListener('click', function (ev) {
      showTagEdges = !showTagEdges;
      ev.target.textContent = showTagEdges ? 'Hide tag edges' : 'Show tag edges';
      renderGraph();
    });

    document.getElementById('tl-search').addEventListener('input', renderTimeline);
    document.getElementById('tl-scope').addEventListener('change', renderTimeline);
    document.getElementById('tl-type').addEventListener('change', renderTimeline);

    populateScopeFilter();
    renderOverview();
    renderTimeline();
    renderGraph();
    renderHealth();
  })();
  </script>
</body>
</html>
`;
}
