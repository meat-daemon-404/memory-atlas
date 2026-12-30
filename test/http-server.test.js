import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import { createAtlasServer } from '../src/server.js';

async function withServer(fn) {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const server = createAtlasServer({ lake });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, lake });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('HTTP API serves overview, search, scoped chunk denial, timeline, graph, ingest, and MCP simulator', async () => {
  await withServer(async ({ baseUrl, lake }) => {
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.readOnlyMcp, true);

    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.match(html, /Memory Atlas/);

    const traversal = await fetch(`${baseUrl}/..%2Fpackage.json`);
    assert.equal(traversal.status, 403);

    const overview = await fetch(`${baseUrl}/api/overview?scope=project`).then((r) => r.json());
    assert.equal(overview.stats.byScope.restricted, 0);
    assert.ok(overview.stats.hiddenSources > 0);

    const search = await fetch(`${baseUrl}/api/search?scope=project&q=BM25`).then((r) => r.json());
    assert.ok(search.results.length >= 1);

    // Restricted chunk must return 403 to project scope
    const restricted = lake.getAllChunks().find((c) => c.scope === 'restricted');
    const denyChunk = await fetch(`${baseUrl}/api/chunks/${restricted.id}?scope=project`);
    assert.equal(denyChunk.status, 403);

    // MCP simulator escalation denial
    const simDeny = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: 'tok-project-coder',
        rpc: {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'memory_search', arguments: { query: 'reflection', scope: 'personal' } },
        },
      }),
    }).then((r) => r.json());
    assert.equal(simDeny.audit.decision, 'deny');
    assert.equal(simDeny.response.result.isError, true);

    // Local ingest
    const ingested = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Fresh Test Note',
        filename: 'notes/fresh.md',
        scope: 'public',
        tags: 'smoke,test',
        text: '# Fresh Test Note\nLinks to [[Memory Atlas Manifesto]].',
      }),
    }).then((r) => r.json());
    assert.equal(ingested.deduplicated, false);

    const graph = await fetch(`${baseUrl}/api/graph?scope=public`).then((r) => r.json());
    assert.ok(graph.nodes.some((n) => n.title === 'Fresh Test Note'));

    const audit = await fetch(`${baseUrl}/api/audit?decision=deny`).then((r) => r.json());
    assert.ok(audit.entries.length >= 1);

    const badChunk = await fetch(`${baseUrl}/api/chunks/%E0%A4%A?scope=public`);
    assert.equal(badChunk.status, 400);
  });
});
