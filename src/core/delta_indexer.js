/**
 * memory-atlas v3.1 — Incremental SHA-256 Delta Indexer
 *
 * Skips unchanged files & content-identical chunks on re-ingest using a
 * persistent manifest (`delta-manifest.json`), detects modified & deleted
 * origins cleanly, and garbage-collects orphaned chunks/sources atomically.
 *
 * Zero external dependencies. Node >= 20 ESM.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ingestPath, ingestText, resolveLinks, sha256 } from './ingestor.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', 'data']);
const ALLOWED_EXTS = new Set([
  '.md', '.markdown', '.txt', '.jsonl', '.gitlog',
  '.js', '.mjs', '.ts', '.py', '.json', '.yml', '.yaml', '.sql',
]);
const MAX_FILE_BYTES = 1024 * 1024;

export const DELTA_MANIFEST_VERSION = 1;

function normalizeKey(origin) {
  return path.resolve(String(origin || '')).replace(/\\/g, '/').toLowerCase();
}

export function createEmptyManifest() {
  return {
    version: DELTA_MANIFEST_VERSION,
    updatedAt: new Date().toISOString(),
    files: {},
  };
}

export function loadDeltaManifest(manifestPath) {
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return createEmptyManifest();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object' || parsed.files === null) {
      return createEmptyManifest();
    }
    return {
      version: DELTA_MANIFEST_VERSION,
      updatedAt: parsed.updatedAt || new Date().toISOString(),
      files: { ...parsed.files },
    };
  } catch {
    return createEmptyManifest();
  }
}

export function saveDeltaManifest(manifestPath, manifest) {
  if (!manifestPath) return false;
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const payload = {
    version: DELTA_MANIFEST_VERSION,
    updatedAt: new Date().toISOString(),
    files: manifest.files || {},
  };
  const tmp = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, manifestPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return true;
}

function collectFiles(targetPath) {
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Path not found: ${abs}`);
  }
  const rootStat = fs.statSync(abs);
  const files = [];

  const walk = (current) => {
    const st = fs.statSync(current);
    if (st.isDirectory()) {
      const entries = fs.readdirSync(current).sort();
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry)) continue;
        walk(path.join(current, entry));
      }
      return;
    }
    const ext = path.extname(current).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) return;
    if (st.size > MAX_FILE_BYTES) return;
    files.push({
      absPath: current,
      relPath: path.relative(rootStat.isDirectory() ? abs : path.dirname(abs), current) || path.basename(current),
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    });
  };

  walk(abs);
  return files;
}

/**
 * Remove sources (and their unreferenced chunks) whose origins are no longer active.
 */
function pruneOrphanSourcesAndChunks(lake, removeSourceIds) {
  let removedSources = 0;
  let removedChunks = 0;
  if (!removeSourceIds.size) return { removedSources, removedChunks };

  for (const srcId of removeSourceIds) {
    if (lake.sources.delete(srcId)) {
      removedSources += 1;
    }
  }

  const activeChunkIds = new Set();
  for (const src of lake.sources.values()) {
    for (const cid of src.chunkIds || []) {
      activeChunkIds.add(cid);
    }
  }

  for (const chunkId of Array.from(lake.chunks.keys())) {
    if (!activeChunkIds.has(chunkId)) {
      lake.chunks.delete(chunkId);
      removedChunks += 1;
    }
  }

  return { removedSources, removedChunks };
}

function recordDeltaOnLake(lake, stats) {
  const prev = lake.lastDelta && typeof lake.lastDelta === 'object' ? lake.lastDelta : null;
  lake.lastDelta = {
    ...stats,
    totalRuns: (prev?.totalRuns || 0) + 1,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Incrementally ingest an in-memory array of documents (`{ filename, text, origin?, ... }`).
 * Reuses existing chunks whose `chunkHash` matches without re-inserting or duplicating.
 */
export function ingestDeltaDocuments(lake, docs, opts = {}) {
  const started = performance.now();
  const trackDeletes = Boolean(opts.pruneDeleted);
  const existingOrigins = new Map();
  for (const src of lake.sources.values()) {
    existingOrigins.set(src.origin, src);
  }

  const seenOrigins = new Set();
  const removeSourceIds = new Set();

  let addedFiles = 0;
  let modifiedFiles = 0;
  let skippedFiles = 0;
  let addedChunks = 0;
  let reusedChunks = 0;
  let deletedFiles = 0;

  for (const doc of docs) {
    const raw = String(doc.text ?? '');
    const contentHash = sha256(raw);
    const origin = doc.origin || doc.filename || `doc:${contentHash.slice(0, 12)}`;
    seenOrigins.add(origin);

    const prevSource = existingOrigins.get(origin);
    if (prevSource && prevSource.contentHash === contentHash && lake.sources.has(prevSource.id)) {
      skippedFiles += 1;
      reusedChunks += prevSource.chunkCount || (prevSource.chunkIds?.length ?? 0);
      continue;
    }

    if (prevSource) {
      modifiedFiles += 1;
      if (prevSource.id !== `src_${contentHash.slice(0, 12)}`) {
        removeSourceIds.add(prevSource.id);
      }
    } else {
      addedFiles += 1;
    }

    const { source, chunks } = ingestText({ ...doc, origin });
    lake.sources.set(source.id, source);
    for (const chunk of chunks) {
      const existingChunk = lake.chunks.get(chunk.id);
      if (existingChunk && existingChunk.chunkHash === chunk.chunkHash) {
        reusedChunks += 1;
      } else {
        lake.chunks.set(chunk.id, chunk);
        addedChunks += 1;
      }
    }
  }

  if (trackDeletes) {
    for (const [origin, src] of existingOrigins.entries()) {
      if (!seenOrigins.has(origin)) {
        removeSourceIds.add(src.id);
        deletedFiles += 1;
      }
    }
  }

  const { removedSources, removedChunks } = pruneOrphanSourcesAndChunks(lake, removeSourceIds);
  if (addedFiles > 0 || modifiedFiles > 0 || removedSources > 0) {
    lake.edges = resolveLinks(Array.from(lake.sources.values()));
    lake.updatedAt = new Date().toISOString();
  }

  const durationMs = Number((performance.now() - started).toFixed(2));
  const totalEvaluated = docs.length;
  const skipRatio = totalEvaluated > 0 ? Number((skippedFiles / totalEvaluated).toFixed(4)) : 0;

  const stats = {
    mode: 'documents',
    evaluatedFiles: totalEvaluated,
    addedFiles,
    modifiedFiles,
    skippedFiles,
    deletedFiles,
    addedChunks,
    reusedChunks,
    removedChunks,
    removedSources,
    skipRatio,
    durationMs,
    totalSources: lake.sources.size,
    totalChunks: lake.chunks.size,
  };
  recordDeltaOnLake(lake, stats);
  return stats;
}

/**
 * Incrementally ingest a file, directory, or Git repository log using SHA-256 delta tracking.
 *
 * Fast path: if `size` and `mtimeMs` match manifest AND source exists in `lake`, skips
 * reading/hashing file contents entirely unless `verifyHash: true` is passed.
 */
export function ingestDeltaPath(lake, targetPath, opts = {}) {
  const started = performance.now();
  const abs = path.resolve(targetPath);

  if (opts.gitLog) {
    const res = ingestPath(abs, opts);
    const prevByOrigin = new Map();
    for (const src of lake.sources.values()) prevByOrigin.set(src.origin, src);
    let addedFiles = 0;
    let modifiedFiles = 0;
    let skippedFiles = 0;
    let addedChunks = 0;
    let reusedChunks = 0;
    const removeSourceIds = new Set();

    for (const src of res.sources) {
      const prev = prevByOrigin.get(src.origin);
      if (prev && prev.contentHash === src.contentHash) {
        skippedFiles += 1;
        reusedChunks += prev.chunkCount || 0;
        continue;
      }
      if (prev) {
        modifiedFiles += 1;
        if (prev.id !== src.id) removeSourceIds.add(prev.id);
      } else {
        addedFiles += 1;
      }
      lake.sources.set(src.id, src);
      for (const ch of res.chunks.filter((c) => c.sourceId === src.id)) {
        if (lake.chunks.has(ch.id)) reusedChunks += 1;
        else {
          lake.chunks.set(ch.id, ch);
          addedChunks += 1;
        }
      }
    }
    const pruned = pruneOrphanSourcesAndChunks(lake, removeSourceIds);
    lake.edges = resolveLinks(Array.from(lake.sources.values()));
    if (opts.save !== false && lake.lakeFile) lake.save();

    const stats = {
      mode: 'git',
      target: abs,
      evaluatedFiles: res.sources.length,
      addedFiles,
      modifiedFiles,
      skippedFiles,
      deletedFiles: 0,
      addedChunks,
      reusedChunks,
      removedChunks: pruned.removedChunks,
      removedSources: pruned.removedSources,
      skipRatio: res.sources.length ? Number((skippedFiles / res.sources.length).toFixed(4)) : 0,
      durationMs: Number((performance.now() - started).toFixed(2)),
      totalSources: lake.sources.size,
      totalChunks: lake.chunks.size,
    };
    recordDeltaOnLake(lake, stats);
    return stats;
  }

  const manifestPath = opts.manifestPath
    || (lake.dataDir ? path.join(lake.dataDir, 'delta-manifest.json') : null);
  const manifest = opts.manifest || loadDeltaManifest(manifestPath);
  const verifyHash = Boolean(opts.verifyHash);
  const pruneDeleted = opts.pruneDeleted !== false;
  const rootPrefix = normalizeKey(abs);

  const files = collectFiles(abs);
  const seenKeys = new Set();
  const removeSourceIds = new Set();

  let addedFiles = 0;
  let modifiedFiles = 0;
  let skippedFiles = 0;
  let deletedFiles = 0;
  let addedChunks = 0;
  let reusedChunks = 0;
  let bytesRead = 0;
  let bytesSkipped = 0;

  for (const file of files) {
    const key = normalizeKey(file.absPath);
    seenKeys.add(key);
    const prev = manifest.files[key];

    // Stat fast-path: skip disk read when size+mtime match and source is intact in lake
    if (
      !verifyHash
      && prev
      && prev.size === file.size
      && prev.mtimeMs === file.mtimeMs
      && lake.sources.has(prev.sourceId)
    ) {
      skippedFiles += 1;
      reusedChunks += prev.chunkCount || 0;
      bytesSkipped += file.size;
      continue;
    }

    const raw = fs.readFileSync(file.absPath, 'utf8');
    bytesRead += file.size;
    const contentHash = sha256(raw);

    // Content hash fast-path: file touched/mtime bumped but bytes are identical
    if (prev && prev.contentHash === contentHash && lake.sources.has(prev.sourceId)) {
      manifest.files[key] = {
        ...prev,
        size: file.size,
        mtimeMs: file.mtimeMs,
        checkedAt: new Date().toISOString(),
      };
      skippedFiles += 1;
      reusedChunks += prev.chunkCount || 0;
      continue;
    }

    const { source, chunks } = ingestText({
      text: raw,
      filename: file.relPath,
      origin: file.absPath,
      sourceType: opts.sourceType || 'auto',
      scope: opts.scope || null,
      cluster: opts.cluster || null,
      tags: opts.tags || [],
    });

    if (prev) {
      modifiedFiles += 1;
      if (prev.sourceId && prev.sourceId !== source.id) {
        removeSourceIds.add(prev.sourceId);
      }
    } else {
      addedFiles += 1;
    }

    lake.sources.set(source.id, source);
    for (const chunk of chunks) {
      const existing = lake.chunks.get(chunk.id);
      if (existing && existing.chunkHash === chunk.chunkHash) {
        reusedChunks += 1;
      } else {
        lake.chunks.set(chunk.id, chunk);
        addedChunks += 1;
      }
    }

    manifest.files[key] = {
      origin: file.absPath,
      sourceId: source.id,
      contentHash,
      size: file.size,
      mtimeMs: file.mtimeMs,
      chunkCount: chunks.length,
      chunkIds: chunks.map((c) => c.id),
      checkedAt: new Date().toISOString(),
    };
  }

  if (pruneDeleted) {
    for (const [key, entry] of Object.entries(manifest.files)) {
      const inTargetScope = key === rootPrefix || key.startsWith(`${rootPrefix}/`);
      if (inTargetScope && !seenKeys.has(key)) {
        deletedFiles += 1;
        if (entry.sourceId) removeSourceIds.add(entry.sourceId);
        delete manifest.files[key];
      }
    }
  }

  // Only drop a source if no remaining manifest entry references it (content-addressed dedup safety)
  const stillReferenced = new Set(Object.values(manifest.files).map((e) => e.sourceId));
  for (const srcId of Array.from(removeSourceIds)) {
    if (stillReferenced.has(srcId)) {
      removeSourceIds.delete(srcId);
    }
  }

  const pruned = pruneOrphanSourcesAndChunks(lake, removeSourceIds);
  const mutated = addedFiles > 0 || modifiedFiles > 0 || pruned.removedSources > 0 || pruned.removedChunks > 0;
  if (mutated) {
    lake.edges = resolveLinks(Array.from(lake.sources.values()));
    lake.updatedAt = new Date().toISOString();
  }

  const durationMs = Number((performance.now() - started).toFixed(2));
  const skipRatio = files.length > 0 ? Number((skippedFiles / files.length).toFixed(4)) : 0;

  const stats = {
    mode: 'delta',
    target: abs,
    evaluatedFiles: files.length,
    addedFiles,
    modifiedFiles,
    skippedFiles,
    deletedFiles,
    addedChunks,
    reusedChunks,
    removedChunks: pruned.removedChunks,
    removedSources: pruned.removedSources,
    bytesRead,
    bytesSkipped,
    skipRatio,
    durationMs,
    totalSources: lake.sources.size,
    totalChunks: lake.chunks.size,
    manifestPath,
  };

  recordDeltaOnLake(lake, stats);

  if (opts.save !== false) {
    if (lake.lakeFile && mutated) lake.save();
    if (manifestPath) saveDeltaManifest(manifestPath, manifest);
  }

  return stats;
}
