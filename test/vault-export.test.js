import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import { exportEmbeddingChunksJsonl, exportObsidianVault } from '../src/core/vault_export.js';
import { createAtlasServer } from '../src/server.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-vault-exp-'));
}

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

test('exportObsidianVault writes frontmatter markdown notes, _Index.md MOC, and scoped wikilinks atomically', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const dir = makeTempDir();
  try {
    const outDir = path.join(dir, 'vault');
    const res = exportObsidianVault(lake, { callerScope: 'project', outDir });
    assert.equal(res.dryRun, false);
    assert.ok(res.noteCount >= 6);
    assert.equal(res.writtenFiles, res.fileCount);
    assert.ok(res.hiddenSources > 0);
    assert.ok(fs.existsSync(path.join(outDir, '_Index.md')));

    const indexMd = fs.readFileSync(path.join(outDir, '_Index.md'), 'utf8');
    assert.match(indexMd, /^---\n/);
    assert.match(indexMd, /scope: project/);
    assert.doesNotMatch(indexMd, /Year-End Reflection/);
    assert.doesNotMatch(indexMd, /Infra Key Rotation Runbook/);

    // Verify no leftover .tmp files and all notes carry YAML frontmatter
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((ent) => {
      const full = path.join(d, ent.name);
      return ent.isDirectory() ? walk(full) : [full];
    });
    const written = walk(outDir);
    assert.ok(written.every((f) => !f.endsWith('.tmp')));
    assert.ok(written.every((f) => fs.readFileSync(f, 'utf8').startsWith('---\n')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exportObsidianVault scrubs secrets and never leaks higher-scope titles in wikilinks', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const proj = exportObsidianVault(lake, { callerScope: 'project', allowRestricted: false, dryRun: true });
  const joinedProj = proj.files.map((f) => f.content).join('\n');
  assert.doesNotMatch(joinedProj, /sk-demo-0000FAKE/);
  assert.doesNotMatch(joinedProj, /ghp_DEMO000000/);
  assert.doesNotMatch(joinedProj, /Meet-Agent Product Sync\|/);
  assert.doesNotMatch(joinedProj, /Year-End Reflection/);

  const admin = exportObsidianVault(lake, { callerScope: 'restricted', allowRestricted: true, dryRun: true });
  const joinedAdmin = admin.files.map((f) => f.content).join('\n');
  assert.match(joinedAdmin, /Infra Key Rotation Runbook/);
  assert.doesNotMatch(joinedAdmin, /sk-demo-0000FAKE/);
  assert.match(joinedAdmin, /\[REDACTED:API_KEY\]/);
  assert.ok(admin.totalRedactions >= 4);
});

test('exportObsidianVault honors dryRun and includeIndex=false', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const dir = makeTempDir();
  try {
    const outDir = path.join(dir, 'nope');
    const res = exportObsidianVault(lake, { callerScope: 'public', outDir, dryRun: true, includeIndex: false });
    assert.equal(res.writtenFiles, 0);
    assert.equal(fs.existsSync(outDir), false);
    assert.ok(res.files.every((f) => f.relativePath !== '_Index.md'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exportObsidianVault sanitizes hostile cluster/title paths and never escapes outDir', () => {
  const lake = new MemoryLake({ autoLoad: false });
  lake.ingestDocument({
    filename: 'weird.md',
    title: '../../etc/passwd',
    cluster: '..\\..\\escape',
    scope: 'public',
    text: '# Traversal Probe\nSafe body content.',
  });
  const dir = makeTempDir();
  try {
    const outDir = path.join(dir, 'safe-vault');
    const res = exportObsidianVault(lake, { callerScope: 'public', outDir });
    assert.equal(res.noteCount, 1);
    const note = res.files.find((f) => f.relativePath !== '_Index.md');
    assert.ok(!note.relativePath.includes('..'));
    assert.ok(!note.relativePath.includes('\\'));
    assert.ok(fs.existsSync(path.join(outDir, ...note.relativePath.split('/'))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exportObsidianVault applies declarative custom privacy policy redaction rules', () => {
  const lake = new MemoryLake({ autoLoad: false });
  lake.ingestDocument({
    filename: 'proj.md',
    scope: 'project',
    text: '# Internal Note\nCodename PROJ-7788 ready for review.',
  });
  const res = exportObsidianVault(lake, {
    callerScope: 'project',
    dryRun: true,
    policy: { redactPatterns: [{ name: 'codename', type: 'CODENAME', pattern: 'PROJ-\\d+' }] },
  });
  const joined = res.files.map((f) => f.content).join('\n');
  assert.doesNotMatch(joined, /PROJ-7788/);
  assert.match(joined, /\[REDACTED:CODENAME\]/);
});

test('exportObsidianVault fails closed on invalid callerScope', () => {
  const lake = new MemoryLake({ autoLoad: false });
  assert.throws(() => exportObsidianVault(lake, { callerScope: 'root' }), /Default-deny/);
});

test('exportEmbeddingChunksJsonl outputs valid scrubbed JSONL with tokenEstimate and citation', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const res = exportEmbeddingChunksJsonl(lake, { callerScope: 'work', allowRestricted: false });
  assert.ok(res.count >= 10);
  assert.ok(res.hiddenChunks >= 4);
  assert.ok(res.totalTokens > res.count * 5);

  const lines = res.jsonl.trim().split('\n');
  assert.equal(lines.length, res.count);
  for (const line of lines) {
    const rec = JSON.parse(line);
    assert.ok(rec.id.startsWith('chk_'));
    assert.ok(['public', 'project', 'work'].includes(rec.scope));
    assert.ok(rec.embeddingText.length > 0);
    assert.ok(rec.tokenEstimate >= 1);
    assert.match(rec.citation, /^\[.+\] \(.+, id:chk_/);
    assert.doesNotMatch(rec.text, /alice\.chen@example\.invalid/);
    assert.doesNotMatch(rec.text, /sk-demo-0000FAKE/);
  }
});

test('exportEmbeddingChunksJsonl supports sourceType, tag, date, and minChars filters', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const res = exportEmbeddingChunksJsonl(lake, {
    callerScope: 'project',
    sourceType: 'markdown',
    tag: 'bm25',
    since: '2026-12-20',
    minChars: 20,
  });
  assert.ok(res.count >= 1);
  assert.ok(res.records.every((r) => r.sourceType === 'markdown' && r.tags.includes('bm25') && r.date >= '2026-12-20'));
});

test('exportEmbeddingChunksJsonl writes atomically to disk and fails closed on invalid scope', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  assert.throws(() => exportEmbeddingChunksJsonl(lake, { callerScope: 'invalid' }), /Default-deny/);

  const dir = makeTempDir();
  try {
    const outPath = path.join(dir, 'nested', 'chunks.jsonl');
    const res = exportEmbeddingChunksJsonl(lake, { callerScope: 'public', outPath });
    assert.ok(fs.existsSync(outPath));
    assert.equal(fs.readFileSync(outPath, 'utf8'), res.jsonl);
    assert.ok(!fs.readdirSync(path.dirname(outPath)).some((f) => f.endsWith('.tmp')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI export-vault and export-chunks write scoped artifacts cleanly', () => {
  const dir = makeTempDir();
  try {
    const cli = path.resolve('src/cli.js');
    const dataDir = path.join(dir, 'data');
    const vaultDir = path.join(dir, 'vault');
    const chunksFile = path.join(dir, 'chunks.jsonl');

    execFileSync(process.execPath, [cli, 'demo', '--data-dir', dataDir, '--reset']);
    const vaultOut = JSON.parse(execFileSync(process.execPath, [cli, 'export-vault', '--data-dir', dataDir, '--scope', 'project', '--out', vaultDir], { encoding: 'utf8' }));
    assert.ok(vaultOut.noteCount >= 6);
    assert.ok(fs.existsSync(path.join(vaultDir, '_Index.md')));

    const chunkOut = JSON.parse(execFileSync(process.execPath, [cli, 'export-chunks', '--data-dir', dataDir, '--scope', 'project', '--out', chunksFile], { encoding: 'utf8' }));
    assert.equal(chunkOut.ok, true);
    assert.ok(chunkOut.count >= 6);
    assert.ok(fs.existsSync(chunksFile));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /api/export/chunks.jsonl and /api/export/vault enforce privacy scopes', async () => {
  await withServer(async ({ baseUrl }) => {
    const chunksRes = await fetch(`${baseUrl}/api/export/chunks.jsonl?scope=project`);
    assert.equal(chunksRes.status, 200);
    assert.match(chunksRes.headers.get('content-type'), /ndjson/);
    const body = await chunksRes.text();
    assert.doesNotMatch(body, /Year-End Reflection/);
    assert.doesNotMatch(body, /sk-demo-0000FAKE/);

    const vaultRes = await fetch(`${baseUrl}/api/export/vault?scope=project`).then((r) => r.json());
    assert.equal(vaultRes.dryRun, true);
    assert.ok(vaultRes.hiddenSources > 0);

    const badScope = await fetch(`${baseUrl}/api/export/chunks.jsonl?scope=admin`);
    assert.equal(badScope.status, 403);
  });
});
