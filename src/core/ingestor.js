/**
 * Multi-source local ingestor for Memory Atlas.
 * Supports Markdown notes, Git commit logs, code/plain-text summaries,
 * and meeting/agent transcripts (JSONL or Markdown).
 *
 * Produces content-addressed sources & chunks with extracted tags, dates,
 * entities, sensitivity flags, and cross-document backlinks.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { detectSensitivity, normalizeScope } from './privacy.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', 'data']);
const MAX_CHUNK_CHARS = 950;

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

export function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'doc';
}

/**
 * Parse lightweight YAML frontmatter block (`---\nkey: value\n---`).
 */
export function parseFrontmatter(raw) {
  const text = String(raw || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) {
    return { meta: {}, body: text };
  }
  const meta = {};
  const lines = match[1].split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    let val = line.slice(idx + 1).trim();
    if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val
        .slice(1, -1)
        .split(',')
        .map((item) => item.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else {
      val = val.replace(/^["']|["']$/g, '');
      meta[key] = val;
    }
  }
  return { meta, body: text.slice(match[0].length).replace(/^\r?\n+/, '') };
}

export function extractTags(text, seedTags = []) {
  const set = new Set();
  for (const tag of seedTags || []) {
    const cleaned = String(tag || '').trim().replace(/^#/, '').toLowerCase();
    if (cleaned) set.add(cleaned);
  }
  const stripped = String(text || '').replace(/```[\s\S]*?```/g, ' ');
  const matches = stripped.matchAll(/(?:^|[\s,(])#([a-zA-Z][\w/-]{1,31}|[\u4e00-\u9fff]{2,12})(?=$|[\s,.;:!?)）\]】、，。；：！？])/g);
  for (const m of matches) {
    const tag = m[1].toLowerCase();
    if (/^\d+$/.test(tag)) continue;
    set.add(tag);
  }
  return Array.from(set).sort();
}

export function extractWikilinks(text) {
  const links = new Set();
  const str = String(text || '');
  for (const m of str.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
    const target = m[1].trim();
    if (target) links.add(target);
  }
  for (const m of str.matchAll(/\[[^\]]+\]\((?!https?:\/\/|mailto:|#)([^)#\s]+\.(?:md|markdown|txt|jsonl|gitlog))\)/gi)) {
    const base = path.basename(m[1], path.extname(m[1]));
    if (base) links.add(base);
  }
  return Array.from(links);
}

export function extractEntities(text) {
  const set = new Set();
  const str = String(text || '');
  for (const m of str.matchAll(/(?:^|[\s(])@([a-zA-Z][a-zA-Z0-9_-]{2,28})\b/g)) {
    set.add(`@${m[1]}`);
  }
  for (const m of str.matchAll(/`([a-zA-Z_][a-zA-Z0-9_.-]{2,36})`/g)) {
    const sym = m[1];
    if (/^(true|false|null|none|npm|node|git)$/i.test(sym)) continue;
    if (sym.includes('/') && sym.length > 30) continue;
    set.add(sym);
  }
  for (const m of str.matchAll(/\b([A-Z][a-z]+(?:[A-Z][a-zA-Z0-9]+)+)\b/g)) {
    set.add(m[1]);
  }
  return Array.from(set).slice(0, 18);
}

export function extractDate(meta, filename, text) {
  const candidates = [meta?.date, meta?.created, meta?.updated];
  for (const c of candidates) {
    if (c && !Number.isNaN(Date.parse(String(c)))) {
      return new Date(String(c)).toISOString();
    }
  }
  const fnMatch = String(filename || '').match(/(\d{4}-\d{2}-\d{2})/);
  if (fnMatch && !Number.isNaN(Date.parse(fnMatch[1]))) {
    return new Date(`${fnMatch[1]}T09:00:00.000Z`).toISOString();
  }
  const bodyMatch = String(text || '').match(/\b(20\d{2}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2}(?::\d{2})?))?\b/);
  if (bodyMatch) {
    const iso = bodyMatch[2] ? `${bodyMatch[1]}T${bodyMatch[2].length === 5 ? `${bodyMatch[2]}:00` : bodyMatch[2]}Z` : `${bodyMatch[1]}T09:00:00.000Z`;
    if (!Number.isNaN(Date.parse(iso))) return new Date(iso).toISOString();
  }
  return new Date('2026-12-01T09:00:00.000Z').toISOString();
}

export function inferSourceType(filename, rawText = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const base = path.basename(String(filename || '')).toLowerCase();
  if (ext === '.gitlog' || base.includes('gitlog') || base.includes('git-log')) return 'git';
  if (ext === '.jsonl') return 'transcript';
  if (ext === '.md' || ext === '.markdown') {
    if (base.includes('transcript') || base.includes('meeting') || base.includes('minutes')) {
      return 'transcript';
    }
    return 'markdown';
  }
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.yml', '.yaml', '.json', '.sql', '.sh'].includes(ext)) {
    return 'code';
  }
  const sample = String(rawText || '').slice(0, 600);
  if (/^commit [0-9a-f]{7,40}\b/m.test(sample)) return 'git';
  if (sample.trim().startsWith('{') && sample.includes('"speaker"')) return 'transcript';
  return 'markdown';
}

function splitLongBlock(text, maxChars = MAX_CHUNK_CHARS) {
  const safeMax = Math.max(120, Number(maxChars) || MAX_CHUNK_CHARS);
  const cleaned = String(text || '').trim();
  if (cleaned.length <= safeMax) return cleaned ? [cleaned] : [];
  const paragraphs = cleaned.split(/\n{2,}/);
  const out = [];
  let buf = '';
  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;
    if (!buf) {
      buf = p;
    } else if (buf.length + 2 + p.length <= safeMax) {
      buf = `${buf}\n\n${p}`;
    } else {
      out.push(buf);
      buf = p;
    }
  }
  if (buf) out.push(buf);
  return out.flatMap((block) => {
    if (block.length <= safeMax) return [block];
    const parts = [];
    for (let i = 0; i < block.length; i += safeMax) {
      parts.push(block.slice(i, i + safeMax).trim());
    }
    return parts;
  });
}

function chunkMarkdown(body, fallbackTitle) {
  const lines = String(body || '').split(/\r?\n/);
  const sections = [];
  let currentHeading = fallbackTitle;
  let buffer = [];

  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text) {
      sections.push({ heading: currentHeading, text });
    }
    buffer = [];
  };

  let inFence = false;
  let fenceChar = '';
  for (const line of lines) {
    const fenceMatch = line.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      buffer.push(line);
      continue;
    }
    if (!inFence) {
      const headingMatch = line.match(/^(#{1,3})\s+(.+?)\s*$/);
      if (headingMatch) {
        flush();
        currentHeading = headingMatch[2].trim();
        continue;
      }
    }
    buffer.push(line);
  }
  flush();

  const chunks = [];
  for (const section of sections) {
    const pieces = splitLongBlock(section.text);
    for (const piece of pieces) {
      chunks.push({ heading: section.heading, text: piece });
    }
  }
  return chunks.length ? chunks : [{ heading: fallbackTitle, text: String(body || '').trim() }];
}

function chunkGitLog(body, fallbackTitle) {
  const normalized = String(body || '').trim();
  const blocks = normalized.split(/(?=^commit [0-9a-f]{7,40}\b)/gm).map((b) => b.trim()).filter(Boolean);
  if (!blocks.length) {
    return [{ heading: fallbackTitle, text: normalized }];
  }
  const chunks = [];
  for (const block of blocks) {
    const hashMatch = block.match(/^commit ([0-9a-f]{7,40})/);
    const dateMatch = block.match(/^Date:\s*(.+)$/m);
    const lines = block.split(/\r?\n/);
    const msgLines = lines.slice(1).filter((l) => !/^(Author|Date|Merge):/i.test(l.trim())).map((l) => l.trim()).filter(Boolean);
    const subject = msgLines[0] || `Commit ${hashMatch?.[1]?.slice(0, 8) || ''}`;
    const parsedDate = dateMatch && !Number.isNaN(Date.parse(dateMatch[1]))
      ? new Date(dateMatch[1]).toISOString()
      : null;
    chunks.push({
      heading: `${hashMatch ? hashMatch[1].slice(0, 8) : 'commit'} · ${subject}`.slice(0, 96),
      text: block,
      date: parsedDate,
    });
  }
  return chunks;
}

function chunkTranscript(body, fallbackTitle, filename = '') {
  const ext = path.extname(filename).toLowerCase();
  const trimmed = String(body || '').trim();
  if (ext === '.jsonl' || (trimmed.startsWith('{') && trimmed.split(/\r?\n/).length > 0)) {
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    const events = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        const speaker = obj.speaker || obj.role || obj.agent || 'system';
        const content = obj.text || obj.content || obj.message || obj.summary || JSON.stringify(obj);
        const ts = obj.timestamp || obj.time || obj.date || '';
        const prefix = ts ? `[${String(ts).slice(0, 19).replace('T', ' ')}] ` : '';
        events.push({
          line: `${prefix}${speaker}: ${content}`,
          date: ts && !Number.isNaN(Date.parse(ts)) ? new Date(ts).toISOString() : null,
          speaker,
        });
      } catch {
        events.push({ line, date: null, speaker: null });
      }
    }
    if (events.length) {
      const chunks = [];
      let buf = [];
      let bufLen = 0;
      let chunkDate = events[0].date;
      for (let i = 0; i < events.length; i += 1) {
        const ev = events[i];
        if (buf.length && (bufLen + ev.line.length > MAX_CHUNK_CHARS || buf.length >= 6)) {
          chunks.push({
            heading: `${fallbackTitle} · Part ${chunks.length + 1}`,
            text: buf.join('\n'),
            date: chunkDate,
          });
          buf = [];
          bufLen = 0;
          chunkDate = ev.date;
        }
        buf.push(ev.line);
        bufLen += ev.line.length + 1;
        if (!chunkDate && ev.date) chunkDate = ev.date;
      }
      if (buf.length) {
        chunks.push({
          heading: chunks.length ? `${fallbackTitle} · Part ${chunks.length + 1}` : fallbackTitle,
          text: buf.join('\n'),
          date: chunkDate,
        });
      }
      return chunks;
    }
  }
  return chunkMarkdown(trimmed, fallbackTitle);
}

function chunkCode(body, fallbackTitle, filename = '') {
  const lines = String(body || '').split(/\r?\n/);
  const symbols = [];
  for (const line of lines) {
    const fn = line.match(/^(?:export\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_]\w*)/);
    const pyFn = line.match(/^(?:def|class)\s+([A-Za-z_]\w*)/);
    if (fn) symbols.push(fn[1]);
    if (pyFn) symbols.push(pyFn[1]);
  }
  const header = symbols.length
    ? `File: ${path.basename(filename || fallbackTitle)}\nSymbols: ${symbols.slice(0, 12).join(', ')}\n\n`
    : '';
  const pieces = splitLongBlock(body, MAX_CHUNK_CHARS - header.length);
  return pieces.map((piece, idx) => ({
    heading: pieces.length > 1 ? `${fallbackTitle} · Block ${idx + 1}` : fallbackTitle,
    text: idx === 0 ? `${header}${piece}` : piece,
  }));
}

/**
 * Ingest a single text document into a content-addressed source + chunk array.
 */
export function ingestText({
  text,
  filename = 'note.md',
  origin = null,
  sourceType = 'auto',
  scope = null,
  cluster = null,
  tags = [],
  date = null,
  title = null,
} = {}) {
  const raw = String(text ?? '');
  const contentHash = sha256(raw);
  const sourceId = `src_${contentHash.slice(0, 12)}`;

  const { meta, body } = parseFrontmatter(raw);
  const resolvedType = sourceType && sourceType !== 'auto'
    ? sourceType
    : (meta.type || inferSourceType(filename, raw));

  const fallbackTitle = title
    || meta.title
    || (body.match(/^#\s+(.+)$/m)?.[1]?.trim())
    || path.basename(filename, path.extname(filename)).replace(/[-_]+/g, ' ');

  const seedTags = Array.isArray(meta.tags)
    ? [...meta.tags, ...(Array.isArray(tags) ? tags : [])]
    : (typeof meta.tags === 'string'
      ? [...meta.tags.split(',').map((s) => s.trim()), ...(Array.isArray(tags) ? tags : [])]
      : (Array.isArray(tags) ? tags : []));

  const sensitivity = detectSensitivity(raw, filename);
  const explicitScope = normalizeScope(scope || meta.scope);
  // Fail safe: unknown/unspecified scope defaults to `project`, unless sensitive signals push it to `restricted`.
  const resolvedScope = explicitScope || sensitivity.recommendedScope || 'project';
  const resolvedDate = date && !Number.isNaN(Date.parse(date))
    ? new Date(date).toISOString()
    : extractDate(meta, filename, body);

  let rawChunks;
  if (resolvedType === 'git') {
    rawChunks = chunkGitLog(body, fallbackTitle);
  } else if (resolvedType === 'transcript') {
    rawChunks = chunkTranscript(body, fallbackTitle, filename);
  } else if (resolvedType === 'code') {
    rawChunks = chunkCode(body, fallbackTitle, filename);
  } else {
    rawChunks = chunkMarkdown(body, fallbackTitle);
  }

  const sourceTags = extractTags(body, seedTags);
  const sourceLinks = extractWikilinks(body);
  const resolvedCluster = cluster || meta.cluster || sourceTags[0] || resolvedType;
  const slug = slugify(fallbackTitle);

  const chunks = rawChunks.map((rc, index) => {
    const chunkHash = sha256(`${sourceId}:${index}:${rc.text}`);
    const chunkSensitivity = detectSensitivity(rc.text, filename);
    const chunkTags = extractTags(rc.text, sourceTags);
    const chunkLinks = extractWikilinks(rc.text);
    const chunkEntities = extractEntities(rc.text);
    return {
      id: `chk_${chunkHash.slice(0, 12)}`,
      sourceId,
      sourceHash: contentHash,
      chunkHash,
      index,
      sourceType: resolvedType,
      title: fallbackTitle,
      slug,
      heading: rc.heading || fallbackTitle,
      text: rc.text,
      date: rc.date || resolvedDate,
      scope: resolvedScope,
      cluster: resolvedCluster,
      tags: chunkTags,
      entities: chunkEntities,
      outlinkTargets: chunkLinks,
      filename: path.basename(filename),
      origin: origin || filename,
      hasSecrets: chunkSensitivity.hasSecrets,
      secretTypes: chunkSensitivity.redactions.map((r) => r.type),
      redactionCount: chunkSensitivity.totalRedactions,
      charCount: rc.text.length,
    };
  });

  const source = {
    id: sourceId,
    contentHash,
    title: fallbackTitle,
    slug,
    filename: path.basename(filename),
    origin: origin || filename,
    sourceType: resolvedType,
    scope: resolvedScope,
    cluster: resolvedCluster,
    date: resolvedDate,
    tags: sourceTags,
    outlinkTargets: sourceLinks,
    chunkIds: chunks.map((c) => c.id),
    chunkCount: chunks.length,
    hasSecrets: sensitivity.hasSecrets,
    redactionCount: sensitivity.totalRedactions,
    charCount: raw.length,
    ingestedAt: new Date().toISOString(),
  };

  return { source, chunks };
}

/**
 * Ingest a file, directory, or Git repository log.
 */
export function ingestPath(targetPath, opts = {}) {
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Path not found: ${abs}`);
  }
  const stat = fs.statSync(abs);
  const sources = [];
  const chunks = [];

  if (opts.gitLog && stat.isDirectory()) {
    const limit = Math.max(1, Number(opts.gitLimit) || 30);
    const out = execFileSync('git', ['-C', abs, 'log', `-n`, String(limit), '--stat'], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    const res = ingestText({
      text: out,
      filename: `${path.basename(abs)}.gitlog`,
      origin: `git:${abs}`,
      sourceType: 'git',
      scope: opts.scope || 'project',
      cluster: opts.cluster || path.basename(abs),
      tags: ['git', path.basename(abs), ...(opts.tags || [])],
      title: `${path.basename(abs)} Git History`,
    });
    return { sources: [res.source], chunks: res.chunks };
  }

  const walk = (current) => {
    const st = fs.statSync(current);
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(current)) {
        if (SKIP_DIRS.has(entry)) continue;
        walk(path.join(current, entry));
      }
      return;
    }
    const ext = path.extname(current).toLowerCase();
    const allowed = new Set(['.md', '.markdown', '.txt', '.jsonl', '.gitlog', '.js', '.mjs', '.ts', '.py', '.json', '.yml', '.yaml', '.sql']);
    if (!allowed.has(ext)) return;
    if (st.size > 1024 * 1024) return;
    const raw = fs.readFileSync(current, 'utf8');
    const rel = path.relative(stat.isDirectory() ? abs : path.dirname(abs), current) || path.basename(current);
    const res = ingestText({
      text: raw,
      filename: rel,
      origin: current,
      sourceType: opts.sourceType || 'auto',
      scope: opts.scope || null,
      cluster: opts.cluster || null,
      tags: opts.tags || [],
    });
    sources.push(res.source);
    chunks.push(...res.chunks);
  };

  walk(abs);
  return { sources, chunks };
}

/**
 * Resolve cross-document backlinks between sources using [[wikilinks]] and title/slug matches.
 */
export function resolveLinks(sources) {
  const byTitle = new Map();
  const bySlug = new Map();
  for (const src of sources) {
    byTitle.set(src.title.toLowerCase(), src.id);
    bySlug.set(src.slug.toLowerCase(), src.id);
    bySlug.set(slugify(path.basename(src.filename, path.extname(src.filename))), src.id);
  }

  const edges = [];
  const edgeKeys = new Set();

  for (const src of sources) {
    for (const rawTarget of src.outlinkTargets || []) {
      const lower = rawTarget.toLowerCase();
      const targetId = byTitle.get(lower) || bySlug.get(slugify(rawTarget)) || null;
      if (!targetId || targetId === src.id) continue;
      const key = `${src.id}->${targetId}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edges.push({ sourceId: src.id, targetId, label: rawTarget });
    }
  }

  return edges;
}
