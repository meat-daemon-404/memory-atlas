#!/usr/bin/env node
/**
 * memory-atlas v2.0 — Retrieval Precision/Recall/MRR Benchmark
 * Compares `hybrid` (BM25 + TF-IDF Cosine + Recency + Tag/Phrase) vs `bm25` vs `recency`.
 */

import { performance } from 'node:perf_hooks';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';

const lake = new MemoryLake({ autoLoad: false });
loadDemoLake(lake);

// Add extra labeled docs to test lexical vs cosine vs recency discrimination
const extraDocs = [
  {
    filename: 'bench/cache-old.md',
    text: `---\ntitle: LRU Cache Internals\ndate: 2026-04-10\nscope: project\ntags: [cache, perf]\n---\n# LRU Cache Internals\nDoubly linked list and hash map eviction policy for low-latency lookups. Eviction latency stays constant.`,
  },
  {
    filename: 'bench/cache-recent-noise.md',
    text: `---\ntitle: Weekly Standup Notes\ndate: 2026-12-29\nscope: project\ntags: [standup]\n---\n# Weekly Standup Notes\nQuick mention of cache warmup before the release party. Discussed lunch and travel.`,
  },
  {
    filename: 'bench/privacy-policy.md',
    text: `---\ntitle: Scoped Token Matrix\ndate: 2026-11-15\nscope: project\ntags: [privacy, security]\n---\n# Scoped Token Matrix\nDefault-deny scope isolation blocks escalation from project to personal or restricted tiers.`,
  },
  {
    filename: 'bench/bm25-notes.md',
    text: `---\ntitle: Hybrid Ranking Design\ndate: 2026-12-20\nscope: project\ntags: [bm25, search]\n---\n# Hybrid Ranking Design\nFuses Okapi BM25 term saturation with L2-normalized TF-IDF cosine similarity and exponential recency decay.`,
  },
  {
    filename: 'bench/zh-graph.md',
    text: `---\ntitle: 知识图谱导出规范\ndate: 2026-12-24\nscope: project\ntags: [图谱, 离线]\n---\n# 知识图谱导出规范\n使用离线零 CDN 的 SVG 概念关联图展示双链与标签聚类。`,
  },
];
for (const doc of extraDocs) lake.ingestDocument(doc);

const EVAL_SET = [
  { query: 'LRU eviction policy low-latency', expectedTitles: ['LRU Cache Internals'] },
  { query: '"privacy scope" isolation escalation', expectedTitles: ['Scoped Token Matrix', 'Memory Atlas Manifesto'] },
  { query: 'TF-IDF cosine similarity BM25', expectedTitles: ['Hybrid Ranking Design'] },
  { query: 'SVG 知识图谱 离线', expectedTitles: ['知识图谱导出规范'] },
  { query: 'default-deny scope matrix', expectedTitles: ['Scoped Token Matrix'] },
  { query: 'release standup cache warmup', expectedTitles: ['Weekly Standup Notes'] },
];

for (const mode of ['hybrid', 'bm25', 'recency']) {
  let p3Sum = 0;
  let r5Sum = 0;
  let mrrSum = 0;
  const t0 = performance.now();

  for (const item of EVAL_SET) {
    const res = lake.search(item.query, { callerScope: 'project', mode, limit: 5, now: Date.parse('2026-12-30T12:00:00Z') });
    const titles = res.results.map((r) => r.chunk.title);
    const expected = new Set(item.expectedTitles);

    const top3 = titles.slice(0, 3);
    const hit3 = top3.filter((t) => expected.has(t)).length;
    p3Sum += hit3 / Math.min(3, Math.max(1, expected.size));

    const uniqueHits5 = new Set(titles.filter((t) => expected.has(t))).size;
    r5Sum += uniqueHits5 / expected.size;

    const firstIdx = titles.findIndex((t) => expected.has(t));
    mrrSum += firstIdx >= 0 ? 1 / (firstIdx + 1) : 0;
  }

  const elapsedMs = performance.now() - t0;
  const n = EVAL_SET.length;
  console.log(
    `${mode.padEnd(8)} | P@3=${((p3Sum / n) * 100).toFixed(1)}% | R@5=${((r5Sum / n) * 100).toFixed(1)}% | MRR=${(mrrSum / n).toFixed(3)} | avg=${(elapsedMs / n).toFixed(2)}ms/query`,
  );
}
