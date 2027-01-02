/**
 * Zero-dependency BM25 + recency + tag-boost search engine
 * and content-addressed MemoryLake store for Memory Atlas.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  canAccess,
  filterChunksByScope,
  normalizeScope,
  sanitizeChunk,
  SCOPE_RANK,
  SCOPES,
} from './privacy.js';
import { ingestText, resolveLinks } from './ingestor.js';
import { AuditLogger } from './audit.js';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'you', 'your', 'can', 'will', 'into',
  'about', 'also', 'our', 'their', 'there', 'what', 'when', 'where', 'which',
  'how', 'why', 'all', 'any', 'one', 'two', 'use', 'used', 'using',
]);

/**
 * Tokenize ASCII words and CJK bigrams/unigrams for hybrid local recall.
 */
export function tokenize(input) {
  const text = String(input || '').toLowerCase();
  const tokens = [];

  // ASCII / alphanumeric words & hyphenated terms
  for (const match of text.matchAll(/[a-z0-9][a-z0-9_.-]{1,40}/g)) {
    const word = match[0].replace(/^[._-]+|[._-]+$/g, '');
    if (word.length < 2 || STOP_WORDS.has(word)) continue;
    tokens.push(word);
    if (word.includes('-') || word.includes('_') || word.includes('.')) {
      for (const part of word.split(/[-_.]+/)) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) {
          tokens.push(part);
        }
      }
    }
  }

  // CJK sequences -> bigrams (plus single chars for very short queries)
  for (const match of text.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seq = match[0];
    if (seq.length === 1) {
      tokens.push(seq);
    } else {
      for (let i = 0; i < seq.length - 1; i += 1) {
        tokens.push(seq.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

/**
 * Extract quoted phrase hints (`"privacy scope"`) and `#tag` inline filters.
 */
export function parseQuery(rawQuery) {
  const raw = String(rawQuery || '').trim();
  const phrases = [];
  const tags = [];

  let stripped = raw.replace(/"([^"]+)"/g, (_, phrase) => {
    const clean = phrase.trim().toLowerCase();
    if (clean) phrases.push(clean);
    return ' ';
  });

  stripped = stripped.replace(/(?:^|\s)#([a-zA-Z][\w/-]{1,31}|[\u4e00-\u9fff]{2,12})\b/g, (_, tag) => {
    tags.push(tag.toLowerCase());
    return ' ';
  });

  const terms = Array.from(new Set(tokenize(stripped)));
  const phraseTerms = phrases.flatMap((p) => tokenize(p));
  const allTerms = Array.from(new Set([...terms, ...phraseTerms]));

  return { raw, phrases, tags, terms, allTerms };
}

function makeSnippet(text, queryTerms, phrases, maxLen = 220) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (raw.length <= maxLen) return raw;
  const lower = raw.toLowerCase();
  let bestIdx = -1;

  for (const phrase of phrases) {
    const idx = lower.indexOf(phrase);
    if (idx >= 0) {
      bestIdx = idx;
      break;
    }
  }
  if (bestIdx < 0) {
    for (const term of queryTerms) {
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        bestIdx = idx;
        break;
      }
    }
  }
  if (bestIdx < 0) {
    return `${raw.slice(0, maxLen).trim()}…`;
  }
  const start = Math.max(0, bestIdx - 60);
  const end = Math.min(raw.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < raw.length ? '…' : '';
  return `${prefix}${raw.slice(start, end).trim()}${suffix}`;
}

const MODE_WEIGHTS = Object.freeze({
  hybrid: { bm25: 0.55, tfidfCosine: 2.8, recency: 0.55, titleBoost: 0.6, tagBoost: 0.85, phraseBoost: 2.1 },
  bm25: { bm25: 1.0, tfidfCosine: 0.0, recency: 0.45, titleBoost: 0.65, tagBoost: 0.9, phraseBoost: 2.2 },
  recency: { bm25: 0.18, tfidfCosine: 0.35, recency: 3.0, titleBoost: 0.25, tagBoost: 0.35, phraseBoost: 0.8 },
});

export function normalizeSearchMode(mode) {
  const m = String(mode || 'hybrid').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MODE_WEIGHTS, m) ? m : 'hybrid';
}

/**
 * Pure hybrid ranker combining Okapi BM25, TF-IDF cosine similarity,
 * exponential recency decay, title/tag boosts, and phrase hints.
 * Modes: `hybrid` (default), `bm25`, `recency`.
 * Runs strictly over the caller-authorized chunk slice to prevent IDF/stat leakage.
 */
export function bm25Search(chunks, rawQuery, opts = {}) {
  const {
    limit = 20,
    now = Date.now(),
    k1 = 1.5,
    b = 0.75,
    mode = 'bm25',
    sourceType = null,
    tag = null,
    since = null,
    until = null,
    requirePhrase = false,
  } = opts;

  const resolvedMode = normalizeSearchMode(mode);
  const weights = MODE_WEIGHTS[resolvedMode];

  const parsed = parseQuery(rawQuery);
  const sinceMs = since && !Number.isNaN(Date.parse(since)) ? Date.parse(since) : null;
  const untilMs = until && !Number.isNaN(Date.parse(until)) ? Date.parse(until) : null;
  const filterTags = [
    ...(tag ? [String(tag).toLowerCase().replace(/^#/, '')] : []),
    ...parsed.tags,
  ];

  // Apply structured filters first
  const candidates = chunks.filter((chunk) => {
    if (sourceType && sourceType !== 'all' && chunk.sourceType !== sourceType) return false;
    if (filterTags.length) {
      const chunkTags = (chunk.tags || []).map((t) => t.toLowerCase());
      if (!filterTags.every((ft) => chunkTags.includes(ft))) return false;
    }
    const chunkMs = Date.parse(chunk.date || '');
    if (sinceMs !== null && (!Number.isFinite(chunkMs) || chunkMs < sinceMs)) return false;
    if (untilMs !== null && (!Number.isFinite(chunkMs) || chunkMs > untilMs)) return false;
    if (requirePhrase && parsed.phrases.length) {
      const hay = `${chunk.title} ${chunk.heading} ${chunk.text}`.toLowerCase();
      if (!parsed.phrases.every((p) => hay.includes(p))) return false;
    }
    return true;
  });

  if (!candidates.length) return [];

  // Empty query returns recency-ordered entries
  if (!parsed.allTerms.length && !parsed.phrases.length) {
    return candidates
      .map((chunk) => {
        const parsedMs = Date.parse(chunk.date || '');
        const ageDays = Number.isFinite(parsedMs) ? Math.max(0, (now - parsedMs) / 86400000) : 365;
        const recency = Math.exp(-ageDays / 90);
        const breakdown = {
          mode: resolvedMode,
          bm25: 0,
          tfidfCosine: 0,
          recency: Number(recency.toFixed(3)),
          tagBoost: 0,
          phraseBoost: 0,
          titleBoost: 0,
          finalScore: Number(recency.toFixed(4)),
        };
        return {
          chunk,
          score: Number(recency.toFixed(4)),
          breakdown,
          scoreBreakdown: breakdown,
          matchedTerms: [],
          snippet: makeSnippet(chunk.text, [], []),
        };
      })
      .sort((a, bItem) => Date.parse(bItem.chunk.date || 0) - Date.parse(a.chunk.date || 0))
      .slice(0, Math.max(1, Number(limit) || 20));
  }

  // Build inverted document stats strictly over authorized candidates
  const docs = candidates.map((chunk) => {
    const bodyTokens = tokenize(chunk.text);
    const titleTokens = tokenize(`${chunk.title} ${chunk.heading}`);
    const tf = new Map();
    for (const t of bodyTokens) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of titleTokens) tf.set(t, (tf.get(t) || 0) + 1);
    return {
      chunk,
      tf,
      titleSet: new Set(titleTokens),
      tagSet: new Set((chunk.tags || []).map((t) => t.toLowerCase())),
      len: bodyTokens.length + titleTokens.length,
    };
  });

  const N = docs.length;
  const avgdl = docs.reduce((sum, d) => sum + d.len, 0) / Math.max(1, N);
  const df = new Map();
  for (const term of parsed.allTerms) {
    let count = 0;
    for (const doc of docs) {
      if (doc.tf.has(term)) count += 1;
    }
    df.set(term, count);
  }

  // Precompute smoothed TF-IDF query vector for cosine similarity
  const queryIdf = new Map();
  let qNormSq = 0;
  for (const term of parsed.allTerms) {
    const docFreq = df.get(term) || 0;
    const idf = Math.log(1 + (N + 1) / (docFreq + 1));
    queryIdf.set(term, idf);
    qNormSq += idf * idf;
  }
  const qNorm = Math.sqrt(qNormSq) || 1;

  // Precompute raw document TF-IDF L2 norms across authorized corpus terms
  const docNorms = new Map();
  for (const doc of docs) {
    let normSq = 0;
    for (const [term, freq] of doc.tf.entries()) {
      if (freq <= 0) continue;
      const wTf = 1 + Math.log(freq);
      const idf = queryIdf.get(term) ?? Math.log(1 + (N + 1) / 2);
      const w = wTf * idf;
      normSq += w * w;
    }
    docNorms.set(doc, Math.sqrt(normSq) || 1);
  }

  const results = [];
  for (const doc of docs) {
    let bm25Raw = 0;
    let dot = 0;
    let titleHits = 0;
    let tagHits = 0;
    let phraseHits = 0;
    const matchedTerms = [];

    for (const term of parsed.allTerms) {
      const freq = doc.tf.get(term) || 0;
      if (freq > 0) {
        matchedTerms.push(term);
        const docFreq = df.get(term) || 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = freq + k1 * (1 - b + (b * doc.len) / Math.max(1, avgdl));
        bm25Raw += idf * ((freq * (k1 + 1)) / denom);

        const qWeight = queryIdf.get(term) || 0;
        const dWeight = (1 + Math.log(freq)) * qWeight;
        dot += qWeight * dWeight;

        if (doc.titleSet.has(term)) titleHits += 1;
      }
      if (doc.tagSet.has(term)) tagHits += 1;
    }

    const haystack = `${doc.chunk.title} ${doc.chunk.heading} ${doc.chunk.text}`.toLowerCase();
    for (const phrase of parsed.phrases) {
      if (haystack.includes(phrase)) {
        phraseHits += 1;
      }
    }

    if (bm25Raw === 0 && phraseHits === 0 && tagHits === 0) continue;

    const tfidfCosine = dot / (qNorm * (docNorms.get(doc) || 1));
    const parsedMs = Date.parse(doc.chunk.date || '');
    const ageDays = Number.isFinite(parsedMs) ? Math.max(0, (now - parsedMs) / 86400000) : 365;
    const recencyRaw = Math.exp(-ageDays / 90);

    const bm25Contrib = bm25Raw * weights.bm25;
    const cosineContrib = tfidfCosine * weights.tfidfCosine;
    const titleContrib = titleHits * weights.titleBoost;
    const tagContrib = tagHits * weights.tagBoost;
    const phraseContrib = phraseHits * weights.phraseBoost;
    const recencyContrib = recencyRaw * weights.recency;

    const total = bm25Contrib + cosineContrib + titleContrib + tagContrib + phraseContrib + recencyContrib;

    const scoreBreakdown = {
      mode: resolvedMode,
      bm25: Number(bm25Contrib.toFixed(3)),
      tfidfCosine: Number(tfidfCosine.toFixed(4)),
      cosineWeighted: Number(cosineContrib.toFixed(3)),
      titleBoost: Number(titleContrib.toFixed(3)),
      tagBoost: Number(tagContrib.toFixed(3)),
      phraseBoost: Number(phraseContrib.toFixed(3)),
      recency: Number(recencyContrib.toFixed(3)),
      weights,
      finalScore: Number(total.toFixed(4)),
    };

    results.push({
      chunk: doc.chunk,
      score: Number(total.toFixed(4)),
      breakdown: scoreBreakdown,
      scoreBreakdown,
      matchedTerms: Array.from(new Set(matchedTerms)),
      snippet: makeSnippet(doc.chunk.text, matchedTerms, parsed.phrases),
    });
  }

  results.sort((a, bItem) => bItem.score - a.score || Date.parse(bItem.chunk.date || 0) - Date.parse(a.chunk.date || 0));
  return results.slice(0, Math.max(1, Number(limit) || 20));
}

/**
 * Local content-addressed MemoryLake managing sources, chunks, links, and audit trail.
 */
export class MemoryLake {
  constructor({ dataDir = null, autoLoad = true } = {}) {
    this.dataDir = dataDir ? path.resolve(dataDir) : null;
    this.lakeFile = this.dataDir ? path.join(this.dataDir, 'lake.json') : null;
    this.audit = new AuditLogger({
      filePath: this.dataDir ? path.join(this.dataDir, 'audit.jsonl') : null,
    });
    this.sources = new Map();
    this.chunks = new Map();
    this.edges = [];
    this.lastDelta = null;
    this.updatedAt = new Date().toISOString();

    if (autoLoad && this.lakeFile && fs.existsSync(this.lakeFile)) {
      this.load();
    }
  }

  load() {
    if (!this.lakeFile || !fs.existsSync(this.lakeFile)) return false;
    const raw = JSON.parse(fs.readFileSync(this.lakeFile, 'utf8'));
    this.sources = new Map((raw.sources || []).map((s) => [s.id, s]));
    this.chunks = new Map((raw.chunks || []).map((c) => [c.id, c]));
    this.edges = Array.isArray(raw.edges) ? raw.edges : resolveLinks(Array.from(this.sources.values()));
    this.lastDelta = raw.lastDelta || null;
    this.updatedAt = raw.updatedAt || new Date().toISOString();
    return true;
  }

  save() {
    if (!this.lakeFile) return false;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      sources: Array.from(this.sources.values()),
      chunks: Array.from(this.chunks.values()),
      edges: this.edges,
      lastDelta: this.lastDelta,
    };
    const tmp = `${this.lakeFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.lakeFile);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
    this.updatedAt = payload.updatedAt;
    return true;
  }

  reset() {
    this.sources.clear();
    this.chunks.clear();
    this.edges = [];
    this.lastDelta = null;
    this.updatedAt = new Date().toISOString();
    if (this.lakeFile && fs.existsSync(this.lakeFile)) {
      fs.unlinkSync(this.lakeFile);
    }
    this.audit.clear();
  }

  addIngested(source, chunks) {
    const existed = this.sources.has(source.id);
    this.sources.set(source.id, source);
    for (const chunk of chunks) {
      this.chunks.set(chunk.id, chunk);
    }
    this.edges = resolveLinks(Array.from(this.sources.values()));
    this.updatedAt = new Date().toISOString();
    return { source, chunks, deduplicated: existed };
  }

  ingestDocument(doc) {
    const { source, chunks } = ingestText(doc);
    return this.addIngested(source, chunks);
  }

  getAllChunks() {
    return Array.from(this.chunks.values());
  }

  search(query, opts = {}) {
    const callerScope = normalizeScope(opts.callerScope);
    if (!callerScope) {
      return {
        results: [],
        hiddenCount: this.chunks.size,
        redactionsApplied: 0,
        callerScope: null,
        denied: true,
      };
    }
    const { visible, hiddenCount } = filterChunksByScope(this.getAllChunks(), callerScope, {
      allowRestricted: opts.allowRestricted !== false,
    });
    const mode = normalizeSearchMode(opts.mode || 'hybrid');
    const hits = bm25Search(visible, query, { ...opts, mode });
    const scrub = opts.scrub !== false;
    let redactionsApplied = 0;

    const results = hits.map((hit) => {
      const safeChunk = sanitizeChunk(hit.chunk, { scrub });
      redactionsApplied += safeChunk.totalRedactions || 0;
      const snippetSafe = scrub ? sanitizeChunk({ ...hit.chunk, text: hit.snippet, title: hit.chunk.title }, { scrub: true }).text : hit.snippet;
      return {
        score: hit.score,
        breakdown: hit.breakdown,
        scoreBreakdown: hit.scoreBreakdown,
        matchedTerms: hit.matchedTerms,
        snippet: snippetSafe,
        chunk: safeChunk,
      };
    });

    return {
      mode,
      results,
      totalVisible: visible.length,
      hiddenCount,
      redactionsApplied,
      callerScope,
      denied: false,
    };
  }

  getChunk(chunkId, opts = {}) {
    const callerScope = normalizeScope(opts.callerScope);
    if (!callerScope) {
      return { denied: true, reason: 'Invalid caller scope.' };
    }
    const chunk = this.chunks.get(chunkId);
    if (!chunk) {
      return { found: false, denied: false };
    }
    if (!canAccess(callerScope, chunk.scope, { allowRestricted: opts.allowRestricted !== false })) {
      return { found: true, denied: true, reason: `Scope "${callerScope}" cannot access "${chunk.scope}" record.` };
    }
    const safeChunk = sanitizeChunk(chunk, { scrub: opts.scrub !== false });
    const links = this.getSourceLinks(chunk.sourceId, callerScope, opts);
    const citation = `[${safeChunk.title} · ${safeChunk.heading}] (${safeChunk.sourceType}, ${String(safeChunk.date).slice(0, 10)}, id:${safeChunk.id})`;
    return {
      found: true,
      denied: false,
      chunk: safeChunk,
      citation,
      outlinks: links.outlinks,
      backlinks: links.backlinks,
      redactionsApplied: safeChunk.totalRedactions || 0,
    };
  }

  getSourceLinks(sourceId, callerScope, opts = {}) {
    const allowRestricted = opts.allowRestricted !== false;
    const outlinks = [];
    const backlinks = [];

    for (const edge of this.edges) {
      if (edge.sourceId === sourceId) {
        const target = this.sources.get(edge.targetId);
        if (target && canAccess(callerScope, target.scope, { allowRestricted })) {
          outlinks.push({
            sourceId: target.id,
            title: target.title,
            sourceType: target.sourceType,
            scope: target.scope,
            firstChunkId: target.chunkIds[0] || null,
          });
        }
      }
      if (edge.targetId === sourceId) {
        const src = this.sources.get(edge.sourceId);
        if (src && canAccess(callerScope, src.scope, { allowRestricted })) {
          backlinks.push({
            sourceId: src.id,
            title: src.title,
            sourceType: src.sourceType,
            scope: src.scope,
            firstChunkId: src.chunkIds[0] || null,
          });
        }
      }
    }

    return { outlinks, backlinks };
  }

  listSources(opts = {}) {
    const callerScope = normalizeScope(opts.callerScope);
    if (!callerScope) return { sources: [], hiddenSources: this.sources.size };
    const allowRestricted = opts.allowRestricted !== false;
    const sources = [];
    let hiddenSources = 0;

    for (const src of this.sources.values()) {
      if (!canAccess(callerScope, src.scope, { allowRestricted })) {
        hiddenSources += 1;
        continue;
      }
      if (opts.sourceType && opts.sourceType !== 'all' && src.sourceType !== opts.sourceType) continue;
      sources.push(src);
    }
    sources.sort((a, b) => Date.parse(b.date || 0) - Date.parse(a.date || 0));
    return { sources, hiddenSources };
  }

  timeline(opts = {}) {
    const callerScope = normalizeScope(opts.callerScope);
    if (!callerScope) return { entries: [], hiddenCount: this.chunks.size };
    const { visible, hiddenCount } = filterChunksByScope(this.getAllChunks(), callerScope, {
      allowRestricted: opts.allowRestricted !== false,
    });
    const sinceMs = opts.since && !Number.isNaN(Date.parse(opts.since)) ? Date.parse(opts.since) : null;
    const untilMs = opts.until && !Number.isNaN(Date.parse(opts.until)) ? Date.parse(opts.until) : null;
    const scrub = opts.scrub !== false;
    let redactionsApplied = 0;

    const entries = visible
      .filter((chunk) => {
        if (opts.sourceType && opts.sourceType !== 'all' && chunk.sourceType !== opts.sourceType) return false;
        const ms = Date.parse(chunk.date || '');
        if (sinceMs !== null && (!Number.isFinite(ms) || ms < sinceMs)) return false;
        if (untilMs !== null && (!Number.isFinite(ms) || ms > untilMs)) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.date || 0) - Date.parse(a.date || 0))
      .slice(0, Math.max(1, Number(opts.limit) || 60))
      .map((chunk) => {
        const safe = sanitizeChunk(chunk, { scrub });
        redactionsApplied += safe.totalRedactions || 0;
        return {
          id: safe.id,
          sourceId: safe.sourceId,
          date: safe.date,
          day: String(safe.date || '').slice(0, 10),
          title: safe.title,
          heading: safe.heading,
          sourceType: safe.sourceType,
          scope: safe.scope,
          cluster: safe.cluster,
          tags: safe.tags,
          snippet: makeSnippet(safe.text, [], [], 180),
          redactionCount: safe.totalRedactions || 0,
        };
      });

    return { entries, hiddenCount, redactionsApplied };
  }

  graph(opts = {}) {
    const callerScope = normalizeScope(opts.callerScope);
    if (!callerScope) return { nodes: [], edges: [], clusters: [], hiddenNodes: this.sources.size };
    const allowRestricted = opts.allowRestricted !== false;
    const visibleSources = Array.from(this.sources.values())
      .filter((src) => canAccess(callerScope, src.scope, { allowRestricted }));
    const visibleIds = new Set(visibleSources.map((s) => s.id));
    const edges = this.edges.filter((e) => visibleIds.has(e.sourceId) && visibleIds.has(e.targetId));

    const degree = new Map();
    for (const e of edges) {
      degree.set(e.sourceId, (degree.get(e.sourceId) || 0) + 1);
      degree.set(e.targetId, (degree.get(e.targetId) || 0) + 1);
    }

    const clustersMap = new Map();
    const nodes = visibleSources.map((src) => {
      clustersMap.set(src.cluster, (clustersMap.get(src.cluster) || 0) + 1);
      return {
        id: src.id,
        title: src.title,
        sourceType: src.sourceType,
        scope: src.scope,
        cluster: src.cluster,
        date: src.date,
        chunkCount: src.chunkCount,
        degree: degree.get(src.id) || 0,
        tags: src.tags,
        firstChunkId: src.chunkIds[0] || null,
        hasSecrets: src.hasSecrets,
      };
    });

    const clusters = Array.from(clustersMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

    return {
      nodes,
      edges,
      clusters,
      hiddenNodes: this.sources.size - visibleSources.length,
    };
  }

  stats(opts = {}) {
    const callerScope = normalizeScope(opts.callerScope);
    if (!callerScope) {
      return {
        callerScope: null,
        sources: 0,
        chunks: 0,
        hiddenSources: this.sources.size,
        hiddenChunks: this.chunks.size,
        byType: {},
        byScope: {},
        tags: [],
        backlinks: 0,
        secretChunksVisible: 0,
        redactionCountVisible: 0,
      };
    }
    const allowRestricted = opts.allowRestricted !== false;
    const { visible: visibleChunks, hiddenCount: hiddenChunks } = filterChunksByScope(
      this.getAllChunks(),
      callerScope,
      { allowRestricted },
    );
    const { sources: visibleSources, hiddenSources } = this.listSources({ callerScope, allowRestricted });
    const visibleIds = new Set(visibleSources.map((s) => s.id));
    const backlinks = this.edges.filter((e) => visibleIds.has(e.sourceId) && visibleIds.has(e.targetId)).length;

    const byType = { markdown: 0, git: 0, code: 0, transcript: 0 };
    const byScope = Object.fromEntries(SCOPES.map((s) => [s, 0]));
    const tagCounts = new Map();
    let secretChunksVisible = 0;
    let redactionCountVisible = 0;

    for (const chunk of visibleChunks) {
      byType[chunk.sourceType] = (byType[chunk.sourceType] || 0) + 1;
      byScope[chunk.scope] = (byScope[chunk.scope] || 0) + 1;
      if (chunk.hasSecrets) secretChunksVisible += 1;
      redactionCountVisible += chunk.redactionCount || 0;
      for (const t of chunk.tags || []) {
        tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
      }
    }

    const tags = Array.from(tagCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 18);

    return {
      callerScope,
      maxRank: SCOPE_RANK[callerScope],
      sources: visibleSources.length,
      chunks: visibleChunks.length,
      hiddenSources,
      hiddenChunks,
      byType,
      byScope,
      tags,
      backlinks,
      secretChunksVisible,
      redactionCountVisible,
      auditCount: this.audit.entries.length,
      lastDelta: this.lastDelta,
      updatedAt: this.updatedAt,
    };
  }
}
