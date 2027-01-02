import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import { exportMemoryReportHtml } from '../src/core/report_export.js';
import { MemoryMcpServer } from '../src/core/mcp_server.js';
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

test('exportMemoryReportHtml emits strict zero-CDN HTML with valid inline JS and CSP', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const html = exportMemoryReportHtml(lake, { callerScope: 'project', theme: 'light' });

  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\/(?:cdn\.|fonts\.|unpkg\.|cdnjs\.|jsdelivr)/i);
  assert.match(html, /id="atlas-data"/);
  assert.match(html, /id="graph-svg"/);

  // Extract inline app script and verify JS syntax with node --check
  const match = html.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/body>/);
  assert.ok(match, 'inline script block should exist');
  const tmpFile = path.join(os.tmpdir(), `atlas-report-check-${Date.now()}.js`);
  fs.writeFileSync(tmpFile, match[1], 'utf8');
  try {
    execFileSync(process.execPath, ['--check', tmpFile]);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test('exportMemoryReportHtml enforces scope isolation and scrubs secrets for vault admins', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const projHtml = exportMemoryReportHtml(lake, { callerScope: 'project', allowRestricted: false });
  assert.doesNotMatch(projHtml, /Year-End Reflection/);
  assert.doesNotMatch(projHtml, /sk-demo-0000FAKE/);

  const adminHtml = exportMemoryReportHtml(lake, { callerScope: 'restricted', allowRestricted: true });
  assert.match(adminHtml, /Infra Key Rotation Runbook/);
  assert.doesNotMatch(adminHtml, /sk-demo-0000FAKE/);
  assert.match(adminHtml, /REDACTED:API_KEY/);
});

test('exportMemoryReportHtml escapes embedded </script> sequences to prevent XSS breakout', () => {
  const lake = new MemoryLake({ autoLoad: false });
  lake.ingestDocument({
    filename: 'notes/xss-probe.md',
    scope: 'public',
    text: '# XSS Probe\nPayload </script><script>alert(1)</script> end.',
  });
  const html = exportMemoryReportHtml(lake, { callerScope: 'public' });
  assert.doesNotMatch(html, /<\/script><script>alert\(1\)<\/script>/);
  assert.match(html, /\\u003c\/script\\u003e/);
});

test('exportMemoryReportHtml fails closed on invalid scope', () => {
  const lake = new MemoryLake({ autoLoad: false });
  assert.throws(() => exportMemoryReportHtml(lake, { callerScope: 'invalid' }), /Default-deny/);
});

test('MCP resources/list and templates/list expose only scoped resources', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const mcp = new MemoryMcpServer({ lake, maxScope: 'project', allowRestricted: false });

  const init = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.response.result.serverInfo.version, '3.0.0');
  assert.ok(init.response.result.capabilities.resources);

  const listed = mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
  const uris = listed.response.result.resources.map((r) => r.uri);
  assert.ok(uris.includes('memory://manifest'));
  assert.ok(uris.includes('memory://health'));
  assert.ok(uris.includes('memory://policy'));
  assert.ok(uris.includes('memory://report.html'));
  assert.ok(uris.includes('memory://graph.svg'));

  const restrictedSrc = Array.from(lake.sources.values()).find((s) => s.scope === 'restricted');
  assert.ok(!uris.includes(`memory://source/${restrictedSrc.id}`));

  const templates = mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/templates/list' });
  assert.equal(templates.response.result.resourceTemplates.length, 2);
});

test('MCP resources/read serves scrubbed artifacts and denies higher-scope sources and chunks', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  lake.audit.clear();

  const mcp = new MemoryMcpServer({ lake, maxScope: 'project', allowRestricted: false });

  const statsRes = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'memory://stats' } });
  const statsObj = JSON.parse(statsRes.response.result.contents[0].text);
  assert.equal(statsObj.byScope.restricted, 0);

  const reportRes = mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'memory://report.html' } });
  assert.equal(reportRes.response.result.contents[0].mimeType, 'text/html');
  assert.doesNotMatch(reportRes.response.result.contents[0].text, /sk-demo-0000FAKE/);

  const graphRes = mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'memory://graph.svg' } });
  assert.equal(graphRes.response.result.contents[0].mimeType, 'image/svg+xml');

  const restrictedSrc = Array.from(lake.sources.values()).find((s) => s.scope === 'restricted');
  const denySrc = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'resources/read',
    params: { uri: `memory://source/${restrictedSrc.id}` },
  });
  assert.equal(denySrc.response.error.code, -32003);

  const publicSrc = Array.from(lake.sources.values()).find((s) => s.scope === 'public');
  const okSrc = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'resources/read',
    params: { uri: `memory://source/${publicSrc.id}` },
  });
  assert.equal(JSON.parse(okSrc.response.result.contents[0].text).id, publicSrc.id);

  const badUri = mcp.handleMessage({ jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'file:///etc/passwd' } });
  assert.equal(badUri.response.error.code, -32602);

  assert.equal(lake.audit.list({ decision: 'deny' }).length, 2);
});

test('MCP tools memory_health and memory_prune_plan honor read-only privacy scopes', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const mcp = new MemoryMcpServer({ lake, maxScope: 'project', allowRestricted: false });

  const health = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memory_health', arguments: {} },
  });
  assert.equal(health.response.result.isError, false);
  assert.equal(health.response.result.structuredContent.callerScope, 'project');

  const plan = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'memory_prune_plan', arguments: { minDecayScore: 0.2 } },
  });
  assert.equal(plan.response.result.isError, false);
  assert.equal(plan.response.result.structuredContent.dryRun, true);
});

test('HTTP v3.0 endpoints expose policy, redact, prune, analyze, report.html, and MCP resources', async () => {
  await withServer(async ({ baseUrl, lake }) => {
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.version, '3.2.0');

    const policy = await fetch(`${baseUrl}/api/policy`).then((r) => r.json());
    assert.equal(policy.version, '3.0');

    const redacted = await fetch(`${baseUrl}/api/policy/redact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Token TOK-9999 and sk-demo-0000FAKE1234567890abcdef',
        policy: { redactPatterns: [{ name: 'tok', type: 'TOK', pattern: 'TOK-\\d+' }] },
      }),
    }).then((r) => r.json());
    assert.doesNotMatch(redacted.text, /TOK-9999/);
    assert.doesNotMatch(redacted.text, /sk-demo-0000FAKE/);

    const prunePlan = await fetch(`${baseUrl}/api/prune/plan?scope=project&minDecay=0.05`).then((r) => r.json());
    assert.equal(prunePlan.dryRun, true);

    const dryPost = await fetch(`${baseUrl}/api/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'project', minDecayScore: 0.99 }),
    }).then((r) => r.json());
    assert.equal(dryPost.dryRun, true);
    assert.equal(dryPost.prunedChunks, 0);

    const analyzed = await fetch(`${baseUrl}/api/analyze?scope=project`).then((r) => r.json());
    assert.equal(analyzed.callerScope, 'project');
    assert.ok(analyzed.clusters.length >= 1);

    const reportRes = await fetch(`${baseUrl}/api/report.html?scope=project`);
    assert.equal(reportRes.status, 200);
    assert.match(reportRes.headers.get('content-type'), /text\/html/);
    const reportHtml = await reportRes.text();
    assert.doesNotMatch(reportHtml, /sk-demo-0000FAKE/);

    const listRes = await fetch(`${baseUrl}/api/mcp/resources?scope=project`).then((r) => r.json());
    assert.ok(listRes.resources.some((r) => r.uri === 'memory://manifest'));

    const restrictedSrc = Array.from(lake.sources.values()).find((s) => s.scope === 'restricted');
    const denyRes = await fetch(`${baseUrl}/api/mcp/resource?scope=project&uri=${encodeURIComponent(`memory://source/${restrictedSrc.id}`)}`);
    assert.equal(denyRes.status, 403);
  });
});

test('MCP resources/read denies invalid URIs and non-vault callers on restricted chunks', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const mcp = new MemoryMcpServer({ lake, maxScope: 'restricted', allowRestricted: false });
  const restrictedChunk = lake.getAllChunks().find((c) => c.scope === 'restricted');
  const res = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'resources/read',
    params: { uri: `memory://chunk/${restrictedChunk.id}` },
  });
  assert.equal(res.response.error.code, -32003);
});
