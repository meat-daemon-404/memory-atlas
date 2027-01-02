import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import {
  ingestDeltaDocuments,
  ingestDeltaPath,
  loadDeltaManifest,
  saveDeltaManifest,
} from '../src/core/delta_indexer.js';
import { exportMemoryReportHtml } from '../src/core/report_export.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-delta-'));
}

test('loadDeltaManifest returns empty manifest for missing or corrupt files and save writes atomically', () => {
  const dir = makeTempDir();
  try {
    const manifestPath = path.join(dir, 'delta-manifest.json');
    const missing = loadDeltaManifest(manifestPath);
    assert.equal(missing.version, 1);
    assert.deepEqual(missing.files, {});

    fs.writeFileSync(manifestPath, '{corrupt json', 'utf8');
    const corrupt = loadDeltaManifest(manifestPath);
    assert.deepEqual(corrupt.files, {});

    saveDeltaManifest(manifestPath, { files: { 'a.md': { sourceId: 'src_1' } } });
    const loaded = loadDeltaManifest(manifestPath);
    assert.equal(loaded.files['a.md'].sourceId, 'src_1');
    assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath cold ingests files then skips unchanged files via stat fast-path', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    fs.writeFileSync(path.join(corpus, 'a.md'), '# Alpha\nLinks to [[Beta]].', 'utf8');
    fs.writeFileSync(path.join(corpus, 'b.md'), '# Beta\nCore indexing note.', 'utf8');

    const lake = new MemoryLake({ dataDir });
    const cold = ingestDeltaPath(lake, corpus, { scope: 'project' });
    assert.equal(cold.addedFiles, 2);
    assert.equal(cold.skippedFiles, 0);
    assert.equal(cold.skipRatio, 0);
    assert.ok(cold.addedChunks >= 2);
    assert.equal(lake.edges.length, 1);

    const warm = ingestDeltaPath(lake, corpus, { scope: 'project' });
    assert.equal(warm.addedFiles, 0);
    assert.equal(warm.modifiedFiles, 0);
    assert.equal(warm.skippedFiles, 2);
    assert.equal(warm.skipRatio, 1);
    assert.equal(warm.bytesRead, 0);
    assert.ok(warm.bytesSkipped > 0);
    assert.equal(warm.reusedChunks, cold.addedChunks);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath detects touched-but-identical file via SHA-256 without re-chunking', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    const fileA = path.join(corpus, 'a.md');
    fs.writeFileSync(fileA, '# Stable Doc\nSame content bytes.', 'utf8');

    const lake = new MemoryLake({ dataDir });
    ingestDeltaPath(lake, corpus, { scope: 'project' });

    // Bump mtime without modifying content
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(fileA, future, future);

    const touched = ingestDeltaPath(lake, corpus, { scope: 'project' });
    assert.equal(touched.skippedFiles, 1);
    assert.equal(touched.modifiedFiles, 0);
    assert.equal(touched.addedChunks, 0);
    assert.ok(touched.bytesRead > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath updates modified file and garbage-collects stale chunks cleanly', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    const fileA = path.join(corpus, 'a.md');
    fs.writeFileSync(fileA, '# Note A\nOld unique marker oldcodealpha.', 'utf8');

    const lake = new MemoryLake({ dataDir });
    ingestDeltaPath(lake, corpus, { scope: 'project' });
    assert.equal(lake.search('oldcodealpha', { callerScope: 'project' }).results.length, 1);

    fs.writeFileSync(fileA, '# Note A\nFresh unique marker newcodeomega.', 'utf8');
    const upd = ingestDeltaPath(lake, corpus, { scope: 'project', verifyHash: true });
    assert.equal(upd.modifiedFiles, 1);
    assert.equal(upd.removedSources, 1);
    assert.equal(upd.removedChunks, 1);
    assert.equal(lake.search('oldcodealpha', { callerScope: 'project' }).results.length, 0);
    assert.equal(lake.search('newcodeomega', { callerScope: 'project' }).results.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath prunes deleted files when pruneDeleted=true and keeps them when false', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    const fileA = path.join(corpus, 'a.md');
    const fileB = path.join(corpus, 'b.md');
    fs.writeFileSync(fileA, '# Alpha\nKeep me.', 'utf8');
    fs.writeFileSync(fileB, '# Beta\nRemove me later.', 'utf8');

    const lake = new MemoryLake({ dataDir });
    ingestDeltaPath(lake, corpus, { scope: 'project' });
    fs.unlinkSync(fileB);

    const noPrune = ingestDeltaPath(lake, corpus, { scope: 'project', pruneDeleted: false });
    assert.equal(noPrune.deletedFiles, 0);
    assert.equal(lake.sources.size, 2);

    const pruned = ingestDeltaPath(lake, corpus, { scope: 'project', pruneDeleted: true });
    assert.equal(pruned.deletedFiles, 1);
    assert.equal(pruned.removedSources, 1);
    assert.equal(lake.sources.size, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath preserves shared content-addressed source when one duplicate file is deleted', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    const identical = '# Duplicate Note\nExact same bytes in two files.';
    fs.writeFileSync(path.join(corpus, 'copy1.md'), identical, 'utf8');
    fs.writeFileSync(path.join(corpus, 'copy2.md'), identical, 'utf8');

    const lake = new MemoryLake({ dataDir });
    ingestDeltaPath(lake, corpus, { scope: 'project' });
    assert.equal(lake.sources.size, 1);

    fs.unlinkSync(path.join(corpus, 'copy2.md'));
    const res = ingestDeltaPath(lake, corpus, { scope: 'project' });
    assert.equal(res.deletedFiles, 1);
    assert.equal(res.removedSources, 0);
    assert.equal(lake.sources.size, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath persists delta telemetry across MemoryLake save/reload', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    fs.writeFileSync(path.join(corpus, 'note.md'), '# Persisted\nDelta state check.', 'utf8');

    const lake1 = new MemoryLake({ dataDir });
    ingestDeltaPath(lake1, corpus, { scope: 'public' });
    assert.equal(lake1.lastDelta.addedFiles, 1);

    const lake2 = new MemoryLake({ dataDir });
    assert.equal(lake2.lastDelta.addedFiles, 1);
    const stats = lake2.stats({ callerScope: 'public' });
    assert.equal(stats.lastDelta.totalRuns, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath verifies hashes when verifyHash=true even when stat matches', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    const fp = path.join(corpus, 'x.md');
    fs.writeFileSync(fp, '# Doc\nAAAA', 'utf8');
    const st = fs.statSync(fp);

    const lake = new MemoryLake({ dataDir });
    ingestDeltaPath(lake, corpus, { scope: 'project' });

    // Same byte length and restored mtime, different content
    fs.writeFileSync(fp, '# Doc\nBBBB', 'utf8');
    fs.utimesSync(fp, st.atime, st.mtime);

    const fast = ingestDeltaPath(lake, corpus, { scope: 'project', verifyHash: false });
    assert.equal(fast.skippedFiles, 1);

    const verified = ingestDeltaPath(lake, corpus, { scope: 'project', verifyHash: true });
    assert.equal(verified.modifiedFiles, 1);
    assert.equal(lake.search('BBBB', { callerScope: 'project' }).results.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaDocuments skips unchanged docs, updates modified docs, and prunes deletions', () => {
  const lake = new MemoryLake({ autoLoad: false });
  const r1 = ingestDeltaDocuments(lake, [
    { filename: 'doc1.md', scope: 'project', text: '# Doc 1\nFirst version.' },
    { filename: 'doc2.md', scope: 'project', text: '# Doc 2\nSecond note.' },
  ]);
  assert.equal(r1.addedFiles, 2);
  assert.equal(r1.skippedFiles, 0);

  const r2 = ingestDeltaDocuments(lake, [
    { filename: 'doc1.md', scope: 'project', text: '# Doc 1\nFirst version.' },
    { filename: 'doc2.md', scope: 'project', text: '# Doc 2\nSecond note.' },
  ]);
  assert.equal(r2.skippedFiles, 2);
  assert.equal(r2.addedChunks, 0);

  const r3 = ingestDeltaDocuments(lake, [
    { filename: 'doc1.md', scope: 'project', text: '# Doc 1\nRevised version.' },
  ], { pruneDeleted: true });
  assert.equal(r3.modifiedFiles, 1);
  assert.equal(r3.deletedFiles, 1);
  assert.equal(lake.sources.size, 1);
});

test('exportMemoryReportHtml embeds lastDelta telemetry in overview card when available', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  ingestDeltaDocuments(lake, [
    { filename: 'delta-check.md', scope: 'project', text: '# Delta Check\nTelemetry test.' },
  ]);
  const html = exportMemoryReportHtml(lake, { callerScope: 'project' });
  assert.match(html, /"version":"3\.1\.0"/);
  assert.match(html, /"lastDelta":/);
  assert.match(html, /Delta index \(/);
});

test('CLI ingest --delta skips unchanged files on second run and bench-index prints valid JSON', () => {
  const dir = makeTempDir();
  try {
    const corpus = path.join(dir, 'corpus');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(corpus, { recursive: true });
    fs.writeFileSync(path.join(corpus, 'c.md'), '# CLI Delta\nSmoke test.', 'utf8');

    const cli = path.resolve('src/cli.js');
    const out1 = JSON.parse(execFileSync(process.execPath, [cli, 'ingest', corpus, '--data-dir', dataDir, '--scope', 'project', '--delta'], { encoding: 'utf8' }));
    assert.equal(out1.addedFiles, 1);
    assert.equal(out1.skippedFiles, 0);

    const out2 = JSON.parse(execFileSync(process.execPath, [cli, 'ingest', corpus, '--data-dir', dataDir, '--scope', 'project', '--delta'], { encoding: 'utf8' }));
    assert.equal(out2.addedFiles, 0);
    assert.equal(out2.skippedFiles, 1);
    assert.equal(out2.skipRatio, 1);

    const bench = JSON.parse(execFileSync(process.execPath, [path.resolve('scripts/bench-index.mjs'), '--docs', '25', '--json'], { encoding: 'utf8' }));
    assert.equal(bench.docs, 25);
    assert.equal(bench.warmStat.skipRatio, 1);
    assert.equal(bench.partial5Pct.addedFiles, 1);
    assert.equal(bench.partial5Pct.deletedFiles, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestDeltaPath throws clearly when target path does not exist', () => {
  const lake = new MemoryLake({ autoLoad: false });
  assert.throws(() => ingestDeltaPath(lake, path.join(os.tmpdir(), 'definitely-missing-atlas-dir-9999')), /Path not found/);
});
