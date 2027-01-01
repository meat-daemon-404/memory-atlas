import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import {
  detectDuplicates,
  detectContradictions,
  clusterMemories,
  analyzeMemoryHealth,
} from '../src/core/detector.js';

test('detectDuplicates catches exact and near-duplicate chunks and picks newest canonical chunk', () => {
  const chunks = [
    {
      id: 'c1', sourceId: 's1', title: 'BM25 Spec Old', heading: 'Overview', scope: 'project',
      date: '2026-10-01T00:00:00Z',
      text: 'Okapi BM25 lexical search engine with CJK bigram tokenization and recency decay scoring.',
    },
    {
      id: 'c2', sourceId: 's2', title: 'BM25 Spec Exact Copy', heading: 'Overview', scope: 'project',
      date: '2026-12-20T00:00:00Z',
      text: 'Okapi BM25 lexical search engine with CJK bigram tokenization and recency decay scoring.',
    },
    {
      id: 'c3', sourceId: 's3', title: 'BM25 Spec Near Copy', heading: 'Overview', scope: 'project',
      date: '2026-12-10T00:00:00Z',
      text: 'Okapi BM25 lexical search engine using CJK bigram tokenization and recency decay boost.',
    },
    {
      id: 'c4', sourceId: 's4', title: 'Kitchen Grocery List', heading: 'Food', scope: 'personal',
      date: '2026-12-20T00:00:00Z',
      text: 'Buy fresh apples, oats, coffee beans, and almond milk on Sunday.',
    },
  ];
  const res = detectDuplicates(chunks, { threshold: 0.7 });
  assert.ok(res.pairs.some((p) => p.kind === 'exact'));
  assert.ok(res.pairs.some((p) => p.kind === 'near_duplicate'));
  assert.equal(res.groups.length, 1);
  assert.equal(res.groups[0].canonicalId, 'c2');
  assert.equal(res.groups[0].count, 3);
});

test('detectContradictions detects numeric setting conflicts across chunks', () => {
  const chunks = [
    {
      id: 'a', sourceId: 's1', title: 'Search Spec v1', heading: 'Params', scope: 'project',
      cluster: 'search', tags: ['bm25'], date: '2026-11-01T00:00:00Z',
      text: 'Hybrid BM25 retrieval engine sets k1 = 1.5 and port: 4318 for local search ranking.',
    },
    {
      id: 'b', sourceId: 's2', title: 'Search Spec v2', heading: 'Params', scope: 'project',
      cluster: 'search', tags: ['bm25'], date: '2026-12-28T00:00:00Z',
      text: 'Hybrid BM25 retrieval engine sets k1 = 2.1 and port: 4318 for local search ranking.',
    },
  ];
  const conflicts = detectContradictions(chunks, { minOverlap: 0.2 });
  assert.ok(conflicts.some((c) => c.kind === 'setting_conflict' && c.rule === 'k1'));
  assert.equal(conflicts[0].severity, 'high');
});

test('detectContradictions detects timeline quarter conflicts', () => {
  const chunks = [
    {
      id: 'a', sourceId: 's1', title: 'Roadmap Draft', heading: 'Release', scope: 'work',
      cluster: 'planning', tags: ['roadmap'], date: '2026-11-10T00:00:00Z',
      text: 'Meet-Agent JSONL transcript exporter release target is Q1 2027 with local indexing.',
    },
    {
      id: 'b', sourceId: 's2', title: 'Roadmap Revision', heading: 'Release', scope: 'work',
      cluster: 'planning', tags: ['roadmap'], date: '2026-12-28T00:00:00Z',
      text: 'Meet-Agent JSONL transcript exporter release target is Q3 2027 with local indexing.',
    },
  ];
  const conflicts = detectContradictions(chunks, { minOverlap: 0.2 });
  assert.ok(conflicts.some((c) => c.kind === 'timeline_conflict' && c.rule === 'target_quarter'));
});

test('detectContradictions detects EN and CJK policy polarity conflicts', () => {
  const chunks = [
    {
      id: 'en1', sourceId: 's1', title: 'MCP Policy A', heading: 'Access', scope: 'project',
      tags: ['mcp'], date: '2026-12-01T00:00:00Z',
      text: 'External MCP agents are allowed to read restricted vault credentials metadata.',
    },
    {
      id: 'en2', sourceId: 's2', title: 'MCP Policy B', heading: 'Access', scope: 'project',
      tags: ['mcp'], date: '2026-12-25T00:00:00Z',
      text: 'External MCP agents are denied to read restricted vault credentials metadata.',
    },
    {
      id: 'zh1', sourceId: 's3', title: '隐私策略甲', heading: '外发', scope: 'project',
      tags: ['privacy'], date: '2026-12-01T00:00:00Z',
      text: '隐私分级策略允许外部代理读取个人日记与本地归档内容。',
    },
    {
      id: 'zh2', sourceId: 's4', title: '隐私策略乙', heading: '外发', scope: 'project',
      tags: ['privacy'], date: '2026-12-20T00:00:00Z',
      text: '隐私分级策略禁止外部代理读取个人日记与本地归档内容。',
    },
  ];
  const conflicts = detectContradictions(chunks, { minOverlap: 0.2 });
  assert.ok(conflicts.some((c) => c.chunkA.id === 'en1' && c.chunkB.id === 'en2' && c.kind === 'polarity_conflict'));
  assert.ok(conflicts.some((c) => c.chunkA.id === 'zh1' && c.chunkB.id === 'zh2' && c.kind === 'polarity_conflict'));
});

test('clusterMemories groups related chunks deterministically with centroid and cohesion', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const projectChunks = lake.getAllChunks().filter((c) => c.scope === 'public' || c.scope === 'project');
  const clusters = clusterMemories(projectChunks, { similarityThreshold: 0.18 });
  assert.ok(clusters.length >= 1);
  for (const cls of clusters) {
    assert.ok(cls.centroidChunkId);
    assert.ok(cls.cohesion >= 0 && cls.cohesion <= 1);
    assert.ok(cls.memberIds.length === cls.memberCount);
  }
});

test('analyzeMemoryHealth enforces strict scope isolation without leaking restricted conflicts', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  lake.ingestDocument({
    filename: 'restricted/dup-secret.md',
    scope: 'restricted',
    text: '# Secret Copy\nStaging LLM Gateway Key: `sk-demo-0000FAKE1234567890abcdef` port: 9999.',
  });
  lake.ingestDocument({
    filename: 'project/port-note.md',
    scope: 'project',
    text: '# Service Port\nStaging LLM Gateway runs on port: 4318 locally.',
  });

  const proj = analyzeMemoryHealth(lake, { callerScope: 'project', allowRestricted: false });
  assert.equal(proj.denied, false);
  const serialized = JSON.stringify(proj);
  assert.doesNotMatch(serialized, /sk-demo-0000FAKE/);
  assert.doesNotMatch(serialized, /9999/);
  assert.ok(proj.clusters.every((c) => c.scopes.every((s) => s === 'public' || s === 'project')));
});

test('analyzeMemoryHealth fails closed on invalid caller scope', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const denied = analyzeMemoryHealth(lake, { callerScope: 'superuser' });
  assert.equal(denied.denied, true);
  assert.equal(denied.clusters.length, 0);
});
