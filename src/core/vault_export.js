/**
 * memory-atlas v3.2.0 — Privacy-Scoped Obsidian Vault & Embedding JSONL Exporters
 *
 * Guarantees:
 * - Zero external dependencies (pure Node >= 20 ESM).
 * - Default-deny scope enforcement: higher-scope notes and backlink titles NEVER leak.
 * - Mandatory secret/PII scrubbing via baseline scrubber + optional privacy policy.
 * - Atomic writes and strict path-traversal protection for vault output directories.
 */

import fs from 'node:fs';
import path from 'node:path';
import { canAccess, normalizeScope } from './privacy.js';
import { applyPolicyToText, compilePrivacyPolicy } from './policy_pruner.js';
import { slugify } from './ingestor.js';

function sanitizeSegment(value, fallback = 'note') {
  const cleaned = slugify(String(value || ''))
    .replace(/\.+/g, '-')
    .replace(/[^a-z0-9\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function yamlEscape(value) {
  const str = String(value ?? '').replace(/\r?\n/g, ' ').trim();
  if (/^[A-Za-z0-9_./:-]+$/.test(str) && !/^(true|false|null|yes|no)$/i.test(str)) {
    return str;
  }
  return JSON.stringify(str);
}

function estimateTokens(text) {
  const str = String(text || '');
  const cjkCount = (str.match(/[\u4e00-\u9fff]/g) || []).length;
  const nonCjk = str.replace(/[\u4e00-\u9fff]/g, ' ');
  const wordCount = (nonCjk.match(/[A-Za-z0-9_.-]+/g) || []).length;
  return Math.max(1, Math.ceil(wordCount * 1.3 + cjkCount * 1.1));
}

function assertSafeTarget(rootDir, relativePosix) {
  if (!relativePosix || relativePosix.includes('\0')) {
    throw new Error(`Unsafe export path rejected: "${relativePosix}"`);
  }
  const normalized = relativePosix.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`Path traversal rejected: "${relativePosix}"`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const target = path.resolve(resolvedRoot, ...normalized.split('/'));
  if (!target.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Path escapes output directory: "${relativePosix}"`);
  }
  return target;
}

function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Resolve visible note filename stems for wikilink rendering strictly within caller scope.
 */
function buildVisibleSourceMap(lake, callerScope, allowRestricted) {
  const visible = Array.from(lake.sources.values())
    .filter((src) => canAccess(callerScope, src.scope, { allowRestricted }))
    .sort((a, b) => a.cluster.localeCompare(b.cluster) || a.title.localeCompare(b.title));

  const noteMeta = new Map();
  const usedPaths = new Set();

  for (const src of visible) {
    const clusterDir = sanitizeSegment(src.cluster || src.sourceType, 'general');
    const shortId = String(src.id || '').replace(/^src_/, '').slice(0, 6) || '000000';
    let stem = `${sanitizeSegment(src.title, 'note')}-${shortId}`;
    let relPath = `${clusterDir}/${stem}.md`;
    let n = 2;
    while (usedPaths.has(relPath.toLowerCase())) {
      stem = `${sanitizeSegment(src.title, 'note')}-${shortId}-${n}`;
      relPath = `${clusterDir}/${stem}.md`;
      n += 1;
    }
    usedPaths.add(relPath.toLowerCase());
    noteMeta.set(src.id, { src, clusterDir, stem, relPath });
  }

  return { visible, noteMeta };
}

/**
 * Export a privacy-scoped Markdown / Obsidian vault with YAML frontmatter,
 * scoped `[[wikilinks]]`, mandatory secret scrubbing, and a `_Index.md` MOC.
 */
export function exportObsidianVault(lake, opts = {}) {
  const callerScope = normalizeScope(opts.callerScope || 'project');
  if (!callerScope) {
    throw new Error('Default-deny: valid callerScope is required to export Obsidian vault.');
  }
  const allowRestricted = Boolean(opts.allowRestricted);
  const policy = compilePrivacyPolicy(opts.policy);
  const dryRun = Boolean(opts.dryRun);
  const includeIndex = opts.includeIndex !== false;
  const outDir = opts.outDir ? path.resolve(String(opts.outDir)) : null;

  const { visible, noteMeta } = buildVisibleSourceMap(lake, callerScope, allowRestricted);
  const hiddenSources = lake.sources.size - visible.length;
  const files = [];
  let totalRedactions = 0;
  let totalChunks = 0;
  let totalLinks = 0;
  const byCluster = new Map();

  for (const src of visible) {
    const meta = noteMeta.get(src.id);
    const safeTitleRes = applyPolicyToText(src.title, policy);
    totalRedactions += safeTitleRes.totalRedactions;

    const chunks = (src.chunkIds || [])
      .map((cid) => lake.chunks.get(cid))
      .filter((ch) => ch && canAccess(callerScope, ch.scope, { allowRestricted }))
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

    let noteRedactions = safeTitleRes.totalRedactions;
    const sections = [];
    for (const ch of chunks) {
      totalChunks += 1;
      const hRes = applyPolicyToText(ch.heading || src.title, policy);
      const tRes = applyPolicyToText(ch.text || '', policy);
      noteRedactions += hRes.totalRedactions + tRes.totalRedactions;
      totalRedactions += hRes.totalRedactions + tRes.totalRedactions;
      if (chunks.length > 1 || (hRes.text && hRes.text !== safeTitleRes.text)) {
        sections.push(`## ${hRes.text}\n\n${tRes.text.trim()}`);
      } else {
        sections.push(tRes.text.trim());
      }
    }

    // Strictly scoped wikilinks (never expose titles of hidden sources!)
    const outlinks = [];
    const backlinks = [];
    for (const edge of lake.edges || []) {
      if (edge.sourceId === src.id && noteMeta.has(edge.targetId)) {
        const target = noteMeta.get(edge.targetId);
        const safeTargetTitle = applyPolicyToText(target.src.title, policy).text;
        outlinks.push(`[[${target.stem}|${safeTargetTitle}]]`);
      }
      if (edge.targetId === src.id && noteMeta.has(edge.sourceId)) {
        const from = noteMeta.get(edge.sourceId);
        const safeFromTitle = applyPolicyToText(from.src.title, policy).text;
        backlinks.push(`[[${from.stem}|${safeFromTitle}]]`);
      }
    }
    totalLinks += outlinks.length;

    const tags = Array.from(new Set((src.tags || []).map((t) => String(t).replace(/^#/, '').toLowerCase()))).sort();
    const frontmatterLines = [
      '---',
      `id: ${yamlEscape(src.id)}`,
      `title: ${yamlEscape(safeTitleRes.text)}`,
      `date: ${yamlEscape(String(src.date || '').slice(0, 10))}`,
      `scope: ${yamlEscape(src.scope)}`,
      `type: ${yamlEscape(src.sourceType)}`,
      `cluster: ${yamlEscape(src.cluster || 'general')}`,
      `tags: [${tags.map((t) => yamlEscape(t)).join(', ')}]`,
      `chunks: ${chunks.length}`,
      `redactions: ${noteRedactions}`,
      '---',
    ];

    const bodyParts = [
      frontmatterLines.join('\n'),
      '',
      `# ${safeTitleRes.text}`,
      '',
      sections.join('\n\n'),
    ];

    if (outlinks.length || backlinks.length) {
      bodyParts.push('', '---', '', '## Connections');
      if (outlinks.length) {
        bodyParts.push(`- **Outlinks:** ${outlinks.join(', ')}`);
      }
      if (backlinks.length) {
        bodyParts.push(`- **Backlinks:** ${backlinks.join(', ')}`);
      }
    }

    const content = `${bodyParts.join('\n')}\n`;
    files.push({
      relativePath: meta.relPath,
      sourceId: src.id,
      title: safeTitleRes.text,
      scope: src.scope,
      cluster: meta.clusterDir,
      redactions: noteRedactions,
      bytes: Buffer.byteLength(content, 'utf8'),
      content,
    });

    if (!byCluster.has(meta.clusterDir)) byCluster.set(meta.clusterDir, []);
    byCluster.get(meta.clusterDir).push({
      stem: meta.stem,
      title: safeTitleRes.text,
      scope: src.scope,
      sourceType: src.sourceType,
      date: String(src.date || '').slice(0, 10),
    });
  }

  if (includeIndex) {
    const indexLines = [
      '---',
      'title: Memory Atlas Vault Index',
      `scope: ${yamlEscape(callerScope)}`,
      `sources: ${visible.length}`,
      `chunks: ${totalChunks}`,
      `hidden_above_scope: ${hiddenSources}`,
      `redactions: ${totalRedactions}`,
      `generated_at: ${yamlEscape(new Date().toISOString())}`,
      '---',
      '',
      '# Memory Atlas Vault Index',
      '',
      `Exported strictly within **${callerScope}** scope (**${hiddenSources}** higher-scope source(s) hidden, **${totalRedactions}** secret/PII redactions applied).`,
      '',
    ];

    for (const [cluster, entries] of Array.from(byCluster.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
      indexLines.push(`## ${cluster}`, '');
      for (const entry of entries) {
        indexLines.push(`- [[${entry.stem}|${entry.title}]] — \`${entry.scope}\` · \`${entry.sourceType}\` · ${entry.date}`);
      }
      indexLines.push('');
    }

    const indexContent = `${indexLines.join('\n')}\n`;
    files.unshift({
      relativePath: '_Index.md',
      sourceId: null,
      title: 'Memory Atlas Vault Index',
      scope: callerScope,
      cluster: 'root',
      redactions: 0,
      bytes: Buffer.byteLength(indexContent, 'utf8'),
      content: indexContent,
    });
  }

  let writtenFiles = 0;
  if (outDir && !dryRun) {
    for (const f of files) {
      const target = assertSafeTarget(outDir, f.relativePath);
      atomicWriteFile(target, f.content);
      writtenFiles += 1;
    }
  }

  return {
    callerScope,
    dryRun,
    outDir,
    noteCount: visible.length,
    fileCount: files.length,
    writtenFiles,
    hiddenSources,
    totalChunks,
    totalLinks,
    totalRedactions,
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    files: opts.includeContent === false
      ? files.map(({ content, ...rest }) => rest)
      : files,
  };
}

/**
 * Export privacy-scoped, scrubbed, embedding-ready JSONL chunk records.
 */
export function exportEmbeddingChunksJsonl(lake, opts = {}) {
  const callerScope = normalizeScope(opts.callerScope || 'project');
  if (!callerScope) {
    throw new Error('Default-deny: valid callerScope is required to export embedding chunks.');
  }
  const allowRestricted = Boolean(opts.allowRestricted);
  const policy = compilePrivacyPolicy(opts.policy);
  const sinceMs = opts.since && !Number.isNaN(Date.parse(opts.since)) ? Date.parse(opts.since) : null;
  const untilMs = opts.until && !Number.isNaN(Date.parse(opts.until)) ? Date.parse(opts.until) : null;
  const sourceTypeFilter = opts.sourceType && opts.sourceType !== 'all' ? String(opts.sourceType).toLowerCase() : null;
  const tagFilter = opts.tag ? String(opts.tag).toLowerCase().replace(/^#/, '') : null;
  const minChars = Math.max(0, Number(opts.minChars) || 0);
  const outPath = opts.outPath ? path.resolve(String(opts.outPath)) : null;

  const { noteMeta } = buildVisibleSourceMap(lake, callerScope, allowRestricted);
  const records = [];
  let hiddenChunks = 0;
  let totalTokens = 0;
  let totalRedactions = 0;

  const allChunks = lake.getAllChunks().sort(
    (a, b) => Date.parse(b.date || 0) - Date.parse(a.date || 0) || a.id.localeCompare(b.id),
  );

  for (const ch of allChunks) {
    if (!canAccess(callerScope, ch.scope, { allowRestricted })) {
      hiddenChunks += 1;
      continue;
    }
    if (sourceTypeFilter && ch.sourceType !== sourceTypeFilter) continue;
    if (tagFilter && !(ch.tags || []).some((t) => String(t).toLowerCase() === tagFilter)) continue;
    const ms = Date.parse(ch.date || '');
    if (sinceMs !== null && (!Number.isFinite(ms) || ms < sinceMs)) continue;
    if (untilMs !== null && (!Number.isFinite(ms) || ms > untilMs)) continue;

    const safeTitle = applyPolicyToText(ch.title || '', policy);
    const safeHeading = applyPolicyToText(ch.heading || '', policy);
    const safeText = applyPolicyToText(ch.text || '', policy);
    if (safeText.text.trim().length < minChars) continue;

    const chunkRedactions = safeTitle.totalRedactions + safeHeading.totalRedactions + safeText.totalRedactions;
    totalRedactions += chunkRedactions;

    const tags = Array.from(new Set((ch.tags || []).map((t) => String(t).toLowerCase()))).sort();
    const outlinks = (lake.edges || [])
      .filter((e) => e.sourceId === ch.sourceId && noteMeta.has(e.targetId))
      .map((e) => e.targetId);

    const embeddingText = [
      safeTitle.text,
      safeHeading.text && safeHeading.text !== safeTitle.text ? safeHeading.text : null,
      tags.length ? `tags: ${tags.join(', ')}` : null,
      safeText.text.trim(),
    ].filter(Boolean).join('\n');

    const tokenEstimate = estimateTokens(embeddingText);
    totalTokens += tokenEstimate;

    records.push({
      id: ch.id,
      sourceId: ch.sourceId,
      chunkHash: ch.chunkHash,
      title: safeTitle.text,
      heading: safeHeading.text,
      text: safeText.text.trim(),
      embeddingText,
      date: ch.date,
      scope: ch.scope,
      sourceType: ch.sourceType,
      cluster: ch.cluster,
      tags,
      entities: ch.entities || [],
      outlinkSourceIds: Array.from(new Set(outlinks)),
      tokenEstimate,
      charCount: safeText.text.trim().length,
      redactionsApplied: chunkRedactions,
      citation: `[${safeTitle.text} · ${safeHeading.text}] (${ch.sourceType}, ${String(ch.date || '').slice(0, 10)}, id:${ch.id})`,
    });
  }

  const jsonl = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  if (outPath) {
    atomicWriteFile(outPath, jsonl);
  }

  return {
    callerScope,
    count: records.length,
    hiddenChunks,
    totalTokens,
    totalRedactions,
    bytes: Buffer.byteLength(jsonl, 'utf8'),
    outPath,
    records,
    jsonl,
  };
}
