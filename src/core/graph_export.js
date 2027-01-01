/**
 * memory-atlas v2.0 — Offline Zero-CDN SVG Knowledge Graph Exporter
 * Generates a self-contained, Notion-aesthetic concept association SVG graph
 * from explicit [[wikilinks]] and shared tag affinities, strictly enforcing
 * caller privacy scopes (zero restricted node/edge leakage).
 */

import { canAccess, normalizeScope } from './privacy.js';

const THEMES = Object.freeze({
  light: {
    bg: '#fbfbfa',
    surface: '#ffffff',
    ink: '#37352f',
    muted: '#787774',
    hairline: '#e8e7e4',
    linkSolid: '#2383e2',
    linkTag: '#b4b2ac',
    scopes: {
      public: { fill: '#e8f5ee', stroke: '#2f7d57', text: '#1f543b' },
      project: { fill: '#e7f1fb', stroke: '#2383e2', text: '#164d88' },
      work: { fill: '#fdf0e4', stroke: '#c7742e', text: '#7d4517' },
      personal: { fill: '#f1ecf9', stroke: '#7b5ac2', text: '#4a3280' },
      restricted: { fill: '#fbe9ec', stroke: '#c9435c', text: '#802335' },
    },
  },
  dark: {
    bg: '#191919',
    surface: '#202020',
    ink: '#e8e7e4',
    muted: '#9b9a97',
    hairline: '#333332',
    linkSolid: '#529cca',
    linkTag: '#555553',
    scopes: {
      public: { fill: '#1b2e26', stroke: '#4dab7c', text: '#a3e4c3' },
      project: { fill: '#192a3d', stroke: '#529cca', text: '#a6d4f2' },
      work: { fill: '#332518', stroke: '#d98a4e', text: '#f6caa5' },
      personal: { fill: '#272038', stroke: '#9b7fd4', text: '#d4c3f5' },
      restricted: { fill: '#351c22', stroke: '#d66177', text: '#f5b4c1' },
    },
  },
});

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateLabel(text, maxChars = 22) {
  const s = String(text || '').trim();
  return s.length <= maxChars ? s : `${s.slice(0, maxChars - 1)}…`;
}

/**
 * Compute deterministic radial cluster + gentle repulsion coordinates for nodes.
 */
function layoutNodes(nodes, width, height) {
  const cx = width / 2;
  const cy = height / 2 + 16;
  const clusterGroups = new Map();

  for (const node of nodes) {
    const key = node.cluster || 'general';
    if (!clusterGroups.has(key)) clusterGroups.set(key, []);
    clusterGroups.get(key).push(node);
  }

  const clusters = Array.from(clusterGroups.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const positioned = [];
  const totalClusters = Math.max(1, clusters.length);
  const ringRx = Math.min(width, height) * 0.31;
  const ringRy = Math.min(width, height) * 0.25;

  clusters.forEach(([clusterName, group], cIdx) => {
    const angle = (cIdx / totalClusters) * Math.PI * 2 - Math.PI / 2;
    const gcx = totalClusters === 1 ? cx : cx + Math.cos(angle) * ringRx;
    const gcy = totalClusters === 1 ? cy : cy + Math.sin(angle) * ringRy;
    const sorted = [...group].sort((a, b) => a.title.localeCompare(b.title));
    const localR = sorted.length === 1 ? 0 : Math.min(110, 48 + sorted.length * 14);

    sorted.forEach((node, nIdx) => {
      const a = (nIdx / Math.max(1, sorted.length)) * Math.PI * 2 - Math.PI / 2;
      positioned.push({
        ...node,
        clusterName,
        x: gcx + Math.cos(a) * localR,
        y: gcy + Math.sin(a) * localR,
      });
    });
  });

  // Deterministic pairwise repulsion so labels never pile up
  const padX = 110;
  const padTop = 104;
  const padBottom = 64;
  const minDist = 112;
  for (let iter = 0; iter < 48; iter += 1) {
    for (let i = 0; i < positioned.length; i += 1) {
      for (let j = i + 1; j < positioned.length; j += 1) {
        const a = positioned[i];
        const b = positioned[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.001;
        if (dist < minDist) {
          const push = (minDist - dist) * 0.28;
          dx /= dist;
          dy /= dist;
          a.x -= dx * push;
          a.y -= dy * push;
          b.x += dx * push;
          b.y += dy * push;
        }
      }
    }
    for (const n of positioned) {
      n.x = Math.max(padX, Math.min(width - padX, n.x));
      n.y = Math.max(padTop, Math.min(height - padBottom, n.y));
    }
  }

  return positioned;
}

/**
 * Derive shared-tag affinity edges strictly between visible sources.
 */
function buildTagEdges(sources, existingKeys) {
  const edges = [];
  for (let i = 0; i < sources.length; i += 1) {
    for (let j = i + 1; j < sources.length; j += 1) {
      const a = sources[i];
      const b = sources[j];
      const key = `${a.id}->${b.id}`;
      const rev = `${b.id}->${a.id}`;
      if (existingKeys.has(key) || existingKeys.has(rev)) continue;
      const tagsA = new Set((a.tags || []).map((t) => String(t).toLowerCase()));
      const shared = (b.tags || [])
        .map((t) => String(t).toLowerCase())
        .filter((t) => tagsA.has(t));
      if (shared.length > 0) {
        existingKeys.add(key);
        edges.push({
          sourceId: a.id,
          targetId: b.id,
          kind: 'tag',
          label: `#${shared[0]}`,
          weight: shared.length,
        });
      }
    }
  }
  return edges;
}

/**
 * Export a scoped, offline, zero-CDN SVG knowledge graph from a MemoryLake.
 */
export function exportKnowledgeGraphSvg(lake, opts = {}) {
  const callerScope = normalizeScope(opts.callerScope || 'project');
  if (!callerScope) {
    throw new Error('Default-deny: valid callerScope is required to export knowledge graph.');
  }
  const allowRestricted = Boolean(opts.allowRestricted);
  const themeKey = opts.theme === 'dark' ? 'dark' : 'light';
  const palette = THEMES[themeKey];
  const width = Math.max(640, Number(opts.width) || 1200);
  const height = Math.max(480, Number(opts.height) || 760);
  const includeTagEdges = opts.includeTagEdges !== false;

  const visibleSources = Array.from(lake.sources.values()).filter((src) =>
    canAccess(callerScope, src.scope, { allowRestricted }),
  );
  const visibleIds = new Set(visibleSources.map((s) => s.id));

  const explicitEdges = (lake.edges || [])
    .filter((e) => visibleIds.has(e.sourceId) && visibleIds.has(e.targetId))
    .map((e) => ({ sourceId: e.sourceId, targetId: e.targetId, kind: 'wikilink', label: e.label || 'link', weight: 2 }));

  const edgeKeys = new Set(explicitEdges.map((e) => `${e.sourceId}->${e.targetId}`));
  const tagEdges = includeTagEdges ? buildTagEdges(visibleSources, edgeKeys) : [];
  const allEdges = [...explicitEdges, ...tagEdges];

  const degree = new Map();
  for (const e of allEdges) {
    degree.set(e.sourceId, (degree.get(e.sourceId) || 0) + 1);
    degree.set(e.targetId, (degree.get(e.targetId) || 0) + 1);
  }

  const nodes = layoutNodes(
    visibleSources.map((s) => ({
      id: s.id,
      title: s.title,
      scope: s.scope,
      cluster: s.cluster,
      sourceType: s.sourceType,
      tags: s.tags || [],
      degree: degree.get(s.id) || 0,
    })),
    width,
    height,
  );
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const lines = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Memory Atlas Knowledge Graph">`);
  lines.push(`<title>Memory Atlas Knowledge Graph (${escapeXml(callerScope)})</title>`);
  lines.push(`<rect width="${width}" height="${height}" fill="${palette.bg}" rx="12"/>`);

  // Header bar
  lines.push(`<text x="32" y="42" font-family="ui-sans-serif, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="20" font-weight="600" fill="${palette.ink}">Memory Atlas · Concept Graph</text>`);
  lines.push(`<text x="32" y="64" font-family="ui-monospace, SFMono-Regular, Consolas, monospace" font-size="12" fill="${palette.muted}">scope=${escapeXml(callerScope)} · nodes=${nodes.length} · wikilinks=${explicitEdges.length} · tag-links=${tagEdges.length} · 0 external CDNs</text>`);
  lines.push(`<line x1="32" y1="80" x2="${width - 32}" y2="80" stroke="${palette.hairline}" stroke-width="1"/>`);

  // Legend
  const legendX = width - 360;
  lines.push(`<line x1="${legendX}" y1="40" x2="${legendX + 26}" y2="40" stroke="${palette.linkSolid}" stroke-width="2"/>`);
  lines.push(`<text x="${legendX + 34}" y="44" font-family="ui-sans-serif, -apple-system, sans-serif" font-size="11" fill="${palette.muted}">wikilink</text>`);
  lines.push(`<line x1="${legendX + 94}" y1="40" x2="${legendX + 120}" y2="40" stroke="${palette.linkTag}" stroke-width="1.4" stroke-dasharray="4 4"/>`);
  lines.push(`<text x="${legendX + 128}" y="44" font-family="ui-sans-serif, -apple-system, sans-serif" font-size="11" fill="${palette.muted}">shared #tag</text>`);

  // Edges
  lines.push(`<g class="edges">`);
  for (const edge of allEdges) {
    const a = byId.get(edge.sourceId);
    const b = byId.get(edge.targetId);
    if (!a || !b) continue;
    const isSolid = edge.kind === 'wikilink';
    const stroke = isSolid ? palette.linkSolid : palette.linkTag;
    const opacity = isSolid ? '0.78' : '0.45';
    const dash = isSolid ? '' : ' stroke-dasharray="4 5"';
    const sw = isSolid ? '1.8' : '1.2';
    lines.push(`<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${sw}"${dash}/>`);
  }
  lines.push(`</g>`);

  // Empty state
  if (nodes.length === 0) {
    lines.push(`<text x="${(width / 2).toFixed(1)}" y="${(height / 2).toFixed(1)}" text-anchor="middle" font-family="ui-sans-serif, -apple-system, sans-serif" font-size="15" fill="${palette.muted}">No sources visible under scope "${escapeXml(callerScope)}".</text>`);
  }

  // Nodes
  lines.push(`<g class="nodes">`);
  for (const node of nodes) {
    const sc = palette.scopes[node.scope] || palette.scopes.project;
    const r = Math.min(24, 12 + node.degree * 2.2);
    const label = escapeXml(truncateLabel(node.title, 22));
    const sub = escapeXml(`${node.scope} · ${node.sourceType}`);
    lines.push(`<g>`);
    lines.push(`<title>${escapeXml(node.title)} (${escapeXml(node.scope)} · ${escapeXml(node.sourceType)})</title>`);
    lines.push(`<circle cx="${node.x.toFixed(1)}" cy="${node.y.toFixed(1)}" r="${r.toFixed(1)}" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="2"/>`);
    lines.push(`<text x="${node.x.toFixed(1)}" y="${(node.y + r + 15).toFixed(1)}" text-anchor="middle" font-family="ui-sans-serif, -apple-system, sans-serif" font-size="12" font-weight="600" fill="${palette.ink}">${label}</text>`);
    lines.push(`<text x="${node.x.toFixed(1)}" y="${(node.y + r + 29).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, Consolas, monospace" font-size="9.5" fill="${sc.text}">${sub}</text>`);
    lines.push(`</g>`);
  }
  lines.push(`</g>`);

  // Footer
  lines.push(`<text x="${width - 32}" y="${height - 20}" text-anchor="end" font-family="ui-monospace, Consolas, monospace" font-size="10.5" fill="${palette.muted}">Memory Atlas v3.0 · Offline Privacy-Scoped Graph</text>`);
  lines.push(`</svg>\n`);
  return lines.join('\n');
}
