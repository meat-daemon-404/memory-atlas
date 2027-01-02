#!/usr/bin/env node
/**
 * memory-atlas v3.1 — Incremental Delta Index Throughput Benchmark
 * Measures cold full ingest vs warm no-change delta vs 5% modified delta vs search latency.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MemoryLake } from '../src/core/index.js';
import { ingestDeltaPath } from '../src/core/delta_indexer.js';

function parseCount(argv) {
  const idx = argv.indexOf('--docs');
  if (idx >= 0 && argv[idx + 1]) {
    const n = Number(argv[idx + 1]);
    if (Number.isFinite(n) && n >= 10) return Math.min(2000, Math.round(n));
  }
  return 200;
}

const DOC_COUNT = parseCount(process.argv.slice(2));
const AS_JSON = process.argv.includes('--json');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-bench-idx-'));
const corpusDir = path.join(tmpBase, 'corpus');
const dataDir = path.join(tmpBase, 'data');
fs.mkdirSync(corpusDir, { recursive: true });

try {
  const scopes = ['public', 'project', 'work'];
  const clusters = ['architecture', 'search', 'privacy', 'mcp', 'ops'];

  for (let i = 0; i < DOC_COUNT; i += 1) {
    const scope = scopes[i % scopes.length];
    const cluster = clusters[i % clusters.length];
    const body = [
      '---',
      `title: Benchmark Note ${i}`,
      `date: 2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`,
      `scope: ${scope}`,
      `cluster: ${cluster}`,
      `tags: [${cluster}, bench, doc-${i % 15}]`,
      '---',
      '',
      `# Benchmark Note ${i}`,
      '',
      `Local-first content-addressed indexing record ${i} covering BM25 scoring, privacy scopes, and SHA-256 delta deduplication.`,
      '',
      `## Details ${i}`,
      '',
      `Cross-reference [[Benchmark Note ${(i + 1) % DOC_COUNT}]] for incremental graph updates and low-latency recall. #incremental`,
    ].join('\n');
    fs.writeFileSync(path.join(corpusDir, `note-${String(i).padStart(4, '0')}.md`), body, 'utf8');
  }

  const lake = new MemoryLake({ dataDir, autoLoad: false });

  // 1. Cold full ingest
  const cold = ingestDeltaPath(lake, corpusDir);

  // 2. Warm no-change delta (stat fast-path)
  const warmStat = ingestDeltaPath(lake, corpusDir);

  // 3. Warm hash-verified no-change delta
  const warmHash = ingestDeltaPath(lake, corpusDir, { verifyHash: true });

  // 4. 5% modified + 1 deleted + 1 added delta
  const modifyCount = Math.max(1, Math.round(DOC_COUNT * 0.05));
  for (let i = 0; i < modifyCount; i += 1) {
    const fp = path.join(corpusDir, `note-${String(i).padStart(4, '0')}.md`);
    fs.appendFileSync(fp, `\n\nUpdated revision ${i} with delta marker delta_rev_${i}.\n`, 'utf8');
  }
  fs.unlinkSync(path.join(corpusDir, `note-${String(DOC_COUNT - 1).padStart(4, '0')}.md`));
  fs.writeFileSync(
    path.join(corpusDir, 'note-new.md'),
    '---\ntitle: Delta Added Note\ndate: 2027-01-02\nscope: project\ntags: [delta]\n---\n# Delta Added Note\nFresh incremental document.\n',
    'utf8',
  );
  const partial = ingestDeltaPath(lake, corpusDir);

  // 5. Hybrid search latency on populated lake
  const qStart = performance.now();
  const qRuns = 20;
  for (let i = 0; i < qRuns; i += 1) {
    lake.search('BM25 incremental delta privacy', { callerScope: 'work', mode: 'hybrid', limit: 10 });
  }
  const avgSearchMs = Number(((performance.now() - qStart) / qRuns).toFixed(2));

  const speedupWarm = Number((cold.durationMs / Math.max(0.05, warmStat.durationMs)).toFixed(2));
  const coldRate = Math.round((cold.evaluatedFiles / Math.max(0.001, cold.durationMs / 1000)));
  const warmRate = Math.round((warmStat.evaluatedFiles / Math.max(0.001, warmStat.durationMs / 1000)));

  const summary = {
    docs: DOC_COUNT,
    chunks: lake.chunks.size,
    cold: { durationMs: cold.durationMs, filesPerSec: coldRate, addedChunks: cold.addedChunks },
    warmStat: { durationMs: warmStat.durationMs, filesPerSec: warmRate, skippedFiles: warmStat.skippedFiles, skipRatio: warmStat.skipRatio, speedupVsCold: speedupWarm },
    warmHash: { durationMs: warmHash.durationMs, skippedFiles: warmHash.skippedFiles, skipRatio: warmHash.skipRatio },
    partial5Pct: {
      durationMs: partial.durationMs,
      addedFiles: partial.addedFiles,
      modifiedFiles: partial.modifiedFiles,
      deletedFiles: partial.deletedFiles,
      skippedFiles: partial.skippedFiles,
      removedChunks: partial.removedChunks,
      skipRatio: partial.skipRatio,
    },
    avgHybridSearchMs: avgSearchMs,
  };

  if (AS_JSON) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`Memory Atlas v3.1 — Incremental Index Benchmark (${DOC_COUNT} docs / ${lake.chunks.size} chunks)`);
    console.log(`  cold ingest      : ${cold.durationMs.toFixed(2)} ms (${coldRate} files/s, +${cold.addedChunks} chunks)`);
    console.log(`  warm delta (stat): ${warmStat.durationMs.toFixed(2)} ms (${warmRate} files/s, skipped=${warmStat.skippedFiles}/${DOC_COUNT}, ${speedupWarm}x faster)`);
    console.log(`  warm delta (hash): ${warmHash.durationMs.toFixed(2)} ms (skipped=${warmHash.skippedFiles}/${DOC_COUNT}, ratio=${(warmHash.skipRatio * 100).toFixed(1)}%)`);
    console.log(`  5% delta update  : ${partial.durationMs.toFixed(2)} ms (+${partial.addedFiles} ~${partial.modifiedFiles} -${partial.deletedFiles} =${partial.skippedFiles}, gc=${partial.removedChunks} chunks)`);
    console.log(`  hybrid search    : ${avgSearchMs.toFixed(2)} ms/query (avg over ${qRuns} runs)`);
  }
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}
