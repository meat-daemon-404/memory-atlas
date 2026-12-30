import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import { exportKnowledgeGraphSvg } from '../src/core/graph_export.js';
import { createAtlasServer } from '../src/server.js';
import { MemoryMcpServer } from '../src/core/mcp_server.js';

test('hybrid, bm25, and recency ranking modes return explainable scoreBreakdown', () => {
  const lake = new MemoryLake({ autoLoad: false });
  const now = Date.parse('2026-12-30T12:00:00Z');
  lake.ingestDocument({
    filename: 'old-exact.md',
    text: `---\ntitle: LRU Eviction Engine\ndate: 2026-03-01\nscope: project\ntags: [cache]\n---\n# LRU Eviction Engine\nDeterministic eviction policy with doubly linked list eviction queue.`,
  });
  lake.ingestDocument({
    filename: 'new-mention.md',
    text: `---\ntitle: Recent Standup\ndate: 2026-12-29\nscope: project\ntags: [notes]\n---\n# Recent Standup\nBrief mention of eviction during standup.`,
  });

  const hybrid = lake.search('eviction policy queue', { callerScope: 'project', mode: 'hybrid', now });
  const bm25 = lake.search('eviction policy queue', { callerScope: 'project', mode: 'bm25', now });
  const recency = lake.search('eviction policy queue', { callerScope: 'project', mode: 'recency', now });

  assert.equal(hybrid.mode, 'hybrid');
  assert.equal(bm25.mode, 'bm25');
  assert.equal(recency.mode, 'recency');
  assert.equal(hybrid.results[0].chunk.title, 'LRU Eviction Engine');
  assert.equal(recency.results[0].chunk.title, 'Recent Standup');

  const sb = hybrid.results[0].scoreBreakdown;
  assert.equal(sb.mode, 'hybrid');
  assert.ok(sb.tfidfCosine > 0);
  assert.ok(sb.bm25 > 0);
  assert.ok(Number.isFinite(sb.finalScore));
});

test('exportKnowledgeGraphSvg produces offline zero-CDN SVG honoring privacy scopes', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);

  const projSvg = exportKnowledgeGraphSvg(lake, { callerScope: 'project', theme: 'light' });
  const adminSvg = exportKnowledgeGraphSvg(lake, { callerScope: 'restricted', allowRestricted: true, theme: 'dark' });

  assert.match(projSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(projSvg, /<\/svg>\s*$/);
  assert.doesNotMatch(projSvg, /https?:\/\/(cdn|fonts\.googleapis|unpkg|jsdelivr)/i);
  assert.doesNotMatch(projSvg, /Infra Key Rotation Runbook/);
  assert.match(adminSvg, /Infra Key Rotation Runbook/);
  assert.match(adminSvg, /#191919/);
  assert.throws(() => exportKnowledgeGraphSvg(lake, { callerScope: 'invalid' }), /Default-deny/);
});

test('HTTP /api/graph.svg and MCP memory_search support mode parameter', async () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);

  const mcp = new MemoryMcpServer({ lake, maxScope: 'project' });
  const { response } = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: 'privacy', mode: 'hybrid' } },
  });
  assert.equal(response.result.isError, false);
  assert.ok(response.result.structuredContent.resultCount >= 1);

  const server = createAtlasServer({ lake });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const svgRes = await fetch(`http://127.0.0.1:${port}/api/graph.svg?scope=project&theme=dark`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-type') || '', /image\/svg\+xml/);
    const svg = await svgRes.text();
    assert.match(svg, /^<svg /);
    assert.doesNotMatch(svg, /Infra Key Rotation Runbook/);

    const searchRes = await fetch(`http://127.0.0.1:${port}/api/search?q=privacy&scope=project&mode=recency`).then((r) => r.json());
    assert.equal(searchRes.mode, 'recency');
    assert.ok(searchRes.results[0].scoreBreakdown);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
