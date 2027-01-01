import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import { MemoryMcpServer } from '../src/core/mcp_server.js';

test('MCP server supports initialize, tools/list, all 5 tools, scope denial, scrubbing, and audit logging', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  lake.audit.clear();

  const mcp = new MemoryMcpServer({
    lake,
    maxScope: 'project',
    allowRestricted: false,
    clientName: 'unit-test-agent',
  });

  const init = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.response.result.serverInfo.name, 'memory-atlas');

  const notif = mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.response, null);

  const list = mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const toolNames = list.response.result.tools.map((t) => t.name).sort();
  assert.deepEqual(toolNames, [
    'memory_get_chunk',
    'memory_health',
    'memory_list_sources',
    'memory_prune_plan',
    'memory_search',
    'memory_stats',
    'memory_timeline',
  ]);

  // Allowed search
  const search = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: 'BM25 ranking', limit: 3 } },
  });
  assert.equal(search.response.result.isError, false);
  const searchData = search.response.result.structuredContent;
  assert.ok(searchData.resultCount >= 1);
  assert.ok(searchData.results.every((r) => ['public', 'project'].includes(r.scope)));

  // Escalation attempt must be denied and audited
  const deny = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: 'reflection', scope: 'personal' } },
  });
  assert.equal(deny.response.result.isError, true);
  assert.equal(deny.response.result.structuredContent.error, 'SCOPE_DENIED');

  // get_chunk on allowed chunk
  const allowedChunkId = searchData.results[0].chunkId;
  const getOk = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'memory_get_chunk', arguments: { chunkId: allowedChunkId } },
  });
  assert.equal(getOk.response.result.isError, false);
  assert.ok(getOk.response.result.structuredContent.citation);

  // get_chunk on restricted chunk must deny
  const restrictedChunk = lake.getAllChunks().find((c) => c.scope === 'restricted');
  const getDenied = mcp.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'memory_get_chunk', arguments: { chunkId: restrictedChunk.id } },
  });
  assert.equal(getDenied.response.result.isError, true);
  assert.equal(getDenied.response.result.structuredContent.error, 'SCOPE_DENIED');

  // timeline, list_sources, stats
  const tl = mcp.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'memory_timeline', arguments: { limit: 10 } } });
  assert.equal(tl.response.result.isError, false);
  const srcList = mcp.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'memory_list_sources', arguments: {} } });
  assert.equal(srcList.response.result.isError, false);
  const stats = mcp.handleMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'memory_stats', arguments: {} } });
  assert.equal(stats.response.result.structuredContent.byScope.restricted, 0);

  // Audit trail recorded all 7 tool calls including 2 denials
  const denials = lake.audit.list({ decision: 'deny' });
  assert.equal(denials.length, 2);
  assert.equal(lake.audit.entries.length, 7);

  // Unknown method
  const bad = mcp.handleMessage({ jsonrpc: '2.0', id: 10, method: 'memory_delete_all' });
  assert.equal(bad.response.error.code, -32601);
});

test('MCP server ALWAYS scrubs secrets even for vault-admin callers', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const adminMcp = new MemoryMcpServer({
    lake,
    maxScope: 'restricted',
    allowRestricted: true,
    clientName: 'vault-auditor',
  });
  const res = adminMcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: 'Infra Key Rotation Runbook', limit: 3 } },
  });
  const payload = JSON.stringify(res.response.result.structuredContent);
  assert.doesNotMatch(payload, /sk-demo-0000FAKE/);
  assert.doesNotMatch(payload, /ghp_DEMO000000/);
  assert.match(payload, /REDACTED:API_KEY/);
  assert.ok(res.response.result.structuredContent.redactionsApplied >= 1);
});

test('MCP stdio stream transport supports newline-delimited JSON and Content-Length framing', async () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const mcp = new MemoryMcpServer({ lake, maxScope: 'public' });

  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (c) => chunks.push(c.toString('utf8')));
  mcp.attachStreams(input, output);

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  const raw = chunks.join('');
  const parsed = JSON.parse(raw.trim());
  assert.equal(parsed.id, 42);
  assert.deepEqual(parsed.result, {});
});

test('MCP stdio Content-Length framing survives split multi-byte UTF-8 chunks', async () => {
  const lake = new MemoryLake({ autoLoad: false });
  lake.ingestDocument({
    filename: 'zh/memory.md',
    scope: 'project',
    text: '# 中文笔记\n测试 #记忆图谱 内容。',
  });
  const mcp = new MemoryMcpServer({ lake, maxScope: 'project' });
  const input = new PassThrough();
  const output = new PassThrough();
  let outBuf = Buffer.alloc(0);
  output.on('data', (c) => { outBuf = Buffer.concat([outBuf, c]); });
  mcp.attachStreams(input, output);

  const reqStr = JSON.stringify({
    jsonrpc: '2.0',
    id: 77,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: '中文笔记' } },
  });
  const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(reqStr, 'utf8')}\r\n\r\n${reqStr}`, 'utf8');
  const zhIdx = frame.indexOf(Buffer.from('中', 'utf8'));
  input.write(frame.subarray(0, zhIdx + 1));
  input.write(frame.subarray(zhIdx + 1));
  await new Promise((r) => setTimeout(r, 30));

  const respText = outBuf.toString('utf8');
  assert.match(respText, /^Content-Length:/);
  assert.ok(!respText.includes('\uFFFD'));
  const jsonPart = respText.slice(respText.indexOf('\r\n\r\n') + 4);
  const parsed = JSON.parse(jsonPart);
  assert.equal(parsed.id, 77);
  assert.equal(parsed.result.structuredContent.resultCount, 1);
  assert.equal(parsed.result.structuredContent.results[0].title, '中文笔记');
});
