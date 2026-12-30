import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLake, bm25Search } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import { canAccess, scrubSecrets, authorizeScopeRequest } from '../src/core/privacy.js';

test('secret scrubber redacts credentials, emails, and phones without corrupting ISO dates or hashes', () => {
  const sample = [
    'Date: 2026-12-29',
    'Commit: 9f4c21a8e2b701d5c64498b32a7f0e91a1123c40',
    'OpenAI: sk-demo-0000FAKE1234567890abcdef',
    'GitHub: ghp_DEMO00000000000000000000000000000000',
    'AWS: AKIAIOSFODNN7EXAMPLE',
    'JWT: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.c2lnbmF0dXJlLWRlbW8',
    'webhook_secret="demo_webhook_super_secret_99"',
    'Contact: alice.chen@example.invalid phone +1-555-010-2048',
  ].join('\n');

  const res = scrubSecrets(sample);
  assert.ok(res.hasSecrets);
  assert.ok(res.totalRedactions >= 6);
  assert.match(res.text, /Date: 2026-12-29/);
  assert.match(res.text, /9f4c21a8e2b701d5c64498b32a7f0e91a1123c40/);
  assert.doesNotMatch(res.text, /sk-demo-0000FAKE/);
  assert.doesNotMatch(res.text, /ghp_DEMO000000/);
  assert.doesNotMatch(res.text, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(res.text, /alice\.chen@example\.invalid/);
  assert.doesNotMatch(res.text, /555-010-2048/);
  assert.match(res.text, /\[REDACTED:API_KEY\]/);
  assert.match(res.text, /\[REDACTED:GITHUB_TOKEN\]/);
  assert.match(res.text, /\[REDACTED:EMAIL\]/);
  assert.match(res.text, /\[REDACTED:PHONE\]/);
});

test('default-deny scope matrix prevents escalation and fails closed on invalid scopes', () => {
  assert.equal(canAccess('project', 'public'), true);
  assert.equal(canAccess('project', 'project'), true);
  assert.equal(canAccess('project', 'work'), false);
  assert.equal(canAccess('project', 'personal'), false);
  assert.equal(canAccess('project', 'restricted'), false);
  assert.equal(canAccess('restricted', 'restricted', { allowRestricted: false }), false);
  assert.equal(canAccess('unknown', 'public'), false);
  assert.equal(canAccess(null, 'public'), false);

  const denied = authorizeScopeRequest('project', 'personal', { allowRestricted: false });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /cannot escalate/i);

  const ok = authorizeScopeRequest('work', 'project', { allowRestricted: false });
  assert.equal(ok.allowed, true);
  assert.equal(ok.effectiveScope, 'project');
});

test('project caller cannot read personal or restricted records across all query paths', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);

  const allRestricted = lake.getAllChunks().filter((c) => c.scope === 'restricted' || c.scope === 'personal');
  assert.ok(allRestricted.length >= 3);

  // Search must never leak personal/restricted chunks
  const searchPersonal = lake.search('year-end reflection mom.home sk-demo', { callerScope: 'project', allowRestricted: false });
  assert.equal(searchPersonal.denied, false);
  for (const hit of searchPersonal.results) {
    assert.ok(['public', 'project'].includes(hit.chunk.scope));
    assert.doesNotMatch(hit.chunk.text, /sk-demo-0000FAKE/);
  }

  // Direct getChunk must deny
  for (const secretChunk of allRestricted) {
    const res = lake.getChunk(secretChunk.id, { callerScope: 'project', allowRestricted: false });
    assert.equal(res.denied, true);
    assert.equal(res.chunk, undefined);
  }

  // Timeline, sources, graph, and stats must omit higher scopes
  const tl = lake.timeline({ callerScope: 'project', allowRestricted: false, limit: 100 });
  assert.ok(tl.entries.every((e) => ['public', 'project'].includes(e.scope)));

  const list = lake.listSources({ callerScope: 'project', allowRestricted: false });
  assert.ok(list.sources.every((s) => ['public', 'project'].includes(s.scope)));

  const graph = lake.graph({ callerScope: 'project', allowRestricted: false });
  assert.ok(graph.nodes.every((n) => ['public', 'project'].includes(n.scope)));

  const st = lake.stats({ callerScope: 'project', allowRestricted: false });
  assert.equal(st.byScope.work, 0);
  assert.equal(st.byScope.personal, 0);
  assert.equal(st.byScope.restricted, 0);
  assert.ok(st.hiddenSources > 0);
});

test('BM25 ranks quoted phrase hits and supports tag, sourceType, and CJK queries', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  lake.ingestDocument({
    filename: 'notes/zh-memory.md',
    text: `---\ntitle: 本地记忆架构\ndate: 2026-12-28\nscope: public\ntags: [中文, 记忆]\n---\n\n# 本地记忆架构\n\n采用零依赖 BM25 检索引擎与隐私分级访问控制。`,
  });

  const phraseHits = lake.search('"privacy scope"', { callerScope: 'project' });
  assert.ok(phraseHits.results.length >= 1);
  assert.ok(phraseHits.results[0].breakdown.phraseBoost > 0);

  const tagHits = lake.search('ranking', { callerScope: 'project', tag: 'bm25', sourceType: 'markdown' });
  assert.ok(tagHits.results.length >= 1);
  assert.equal(tagHits.results[0].chunk.sourceType, 'markdown');

  const cjkHits = lake.search('记忆检索', { callerScope: 'public' });
  assert.ok(cjkHits.results.length >= 1);
  assert.equal(cjkHits.results[0].chunk.title, '本地记忆架构');

  const dateHits = lake.search('', { callerScope: 'work', since: '2026-12-27', until: '2026-12-29' });
  assert.ok(dateHits.results.length >= 1);
  assert.ok(dateHits.results.every((r) => r.chunk.date >= '2026-12-27'));
});

test('scrubSecrets redacts URL credentials and BM25 handles malformed dates without NaN', () => {
  const pg = scrubSecrets('DATABASE_URL=postgres://admin:supersecret99@localhost:5432/app');
  assert.equal(pg.hasSecrets, true);
  assert.doesNotMatch(pg.text, /supersecret99/);
  assert.match(pg.text, /\[REDACTED:SECRET\]/);

  const redis = scrubSecrets('redis://:myRedisPass42@127.0.0.1:6379/0');
  assert.equal(redis.hasSecrets, true);
  assert.doesNotMatch(redis.text, /myRedisPass42/);

  const hits = bm25Search(
    [{ id: 'bad1', title: 'Corrupt', heading: 'H', text: 'alpha beta gamma', date: 'not-a-date', tags: [], sourceType: 'markdown' }],
    'alpha',
  );
  assert.equal(hits.length, 1);
  assert.ok(Number.isFinite(hits[0].score));
});
