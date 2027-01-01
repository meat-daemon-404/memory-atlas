/**
 * memory-atlas v3.0 — Contradiction / Duplicate Memory Detector & Clusterer
 *
 * Strictly privacy-scoped: only analyzes chunks accessible to callerScope
 * so hidden personal/restricted records can never influence similarity scores,
 * contradiction pairs, or cluster labels.
 */

import { canAccess, filterChunksByScope, normalizeScope, scrubSecrets } from './privacy.js';
import { tokenize } from './index.js';

function termFreqMap(tokens) {
  const tf = new Map();
  for (const t of tokens) {
    tf.set(t, (tf.get(t) || 0) + 1);
  }
  return tf;
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size && !setB.size) return 0;
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function cosineSimilarity(vecA, vecB) {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const [k, v] of vecA.entries()) {
    magA += v * v;
    const vb = vecB.get(k);
    if (vb !== undefined) dot += v * vb;
  }
  for (const v of vecB.values()) magB += v * v;
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

function normalizeForExactHash(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function buildVectors(chunks) {
  const docs = chunks.map((chunk) => {
    const tokens = tokenize(`${chunk.title || ''} ${chunk.heading || ''} ${chunk.text || ''}`);
    const tf = termFreqMap(tokens);
    return { chunk, tf, tokenSet: new Set(tf.keys()) };
  });

  const N = docs.length;
  const df = new Map();
  for (const doc of docs) {
    for (const term of doc.tokenSet) {
      df.set(term, (df.get(term) || 0) + 1);
    }
  }

  for (const doc of docs) {
    const vec = new Map();
    for (const [term, freq] of doc.tf.entries()) {
      const idf = Math.log(1 + (N + 1) / ((df.get(term) || 0) + 1));
      vec.set(term, (1 + Math.log(freq)) * idf);
    }
    doc.vec = vec;
  }

  return { docs, df };
}

function unionFind(ids) {
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (x) => {
    let curr = x;
    while (parent.get(curr) !== curr) {
      parent.set(curr, parent.get(parent.get(curr)));
      curr = parent.get(curr);
    }
    return curr;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  return { find, union };
}

function safeExcerpt(text, maxLen = 140) {
  const scrubbed = scrubSecrets(String(text || '').replace(/\s+/g, ' ').trim()).text;
  return scrubbed.length <= maxLen ? scrubbed : `${scrubbed.slice(0, maxLen - 1).trim()}…`;
}

function sharedTopTerms(setA, setB, df, limit = 5) {
  const common = [];
  for (const t of setA) {
    if (setB.has(t) && t.length >= 2) common.push(t);
  }
  common.sort((a, b) => (df.get(a) || 999) - (df.get(b) || 999) || a.localeCompare(b));
  return common.slice(0, limit);
}

/**
 * Detect exact and near-duplicate chunks and group them into canonical clusters.
 */
export function detectDuplicates(chunks, { threshold = 0.72 } = {}) {
  if (!chunks.length) return { pairs: [], groups: [] };
  const { docs, df } = buildVectors(chunks);
  const pairs = [];
  const uf = unionFind(chunks.map((c) => c.id));
  const normTexts = docs.map((d) => normalizeForExactHash(d.chunk.text));

  for (let i = 0; i < docs.length; i += 1) {
    for (let j = i + 1; j < docs.length; j += 1) {
      const a = docs[i];
      const b = docs[j];
      const exact = normTexts[i].length > 0 && normTexts[i] === normTexts[j];
      const cos = exact ? 1 : cosineSimilarity(a.vec, b.vec);
      const jac = exact ? 1 : jaccardSimilarity(a.tokenSet, b.tokenSet);
      const combined = exact ? 1 : (cos * 0.65 + jac * 0.35);

      if (exact || combined >= threshold) {
        uf.union(a.chunk.id, b.chunk.id);
        pairs.push({
          kind: exact ? 'exact' : 'near_duplicate',
          similarity: Number(combined.toFixed(4)),
          cosine: Number(cos.toFixed(4)),
          jaccard: Number(jac.toFixed(4)),
          sharedTerms: sharedTopTerms(a.tokenSet, b.tokenSet, df, 6),
          chunkA: {
            id: a.chunk.id,
            sourceId: a.chunk.sourceId,
            title: a.chunk.title,
            heading: a.chunk.heading,
            scope: a.chunk.scope,
            date: a.chunk.date,
          },
          chunkB: {
            id: b.chunk.id,
            sourceId: b.chunk.sourceId,
            title: b.chunk.title,
            heading: b.chunk.heading,
            scope: b.chunk.scope,
            date: b.chunk.date,
          },
        });
      }
    }
  }

  const byRoot = new Map();
  for (const d of docs) {
    const root = uf.find(d.chunk.id);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(d.chunk);
  }

  const groups = [];
  for (const members of byRoot.values()) {
    if (members.length < 2) continue;
    const sorted = [...members].sort((a, b) =>
      Date.parse(b.date || 0) - Date.parse(a.date || 0) || (b.text?.length || 0) - (a.text?.length || 0),
    );
    groups.push({
      canonicalId: sorted[0].id,
      canonicalTitle: sorted[0].title,
      count: sorted.length,
      memberIds: sorted.map((m) => m.id),
      members: sorted.map((m) => ({
        id: m.id,
        title: m.title,
        heading: m.heading,
        scope: m.scope,
        date: m.date,
        charCount: m.text?.length || 0,
      })),
    });
  }

  pairs.sort((a, b) => b.similarity - a.similarity);
  groups.sort((a, b) => b.count - a.count);
  return { pairs, groups };
}

const POLARITY_RULES = Object.freeze([
  { id: 'allow-deny', pos: /\b(?:allow|allowed|permit|permitted|enable|enabled)\b|允许|开启|启用/i, neg: /\b(?:deny|denied|forbid|forbidden|disallow|disable|disabled|block|blocked|prohibit|prohibited)\b|禁止|关闭|禁用|拒绝/i },
  { id: 'must-not', pos: /\b(?:must|always|required|should)\s+(?!not\b|never\b)[a-z]/i, neg: /\b(?:must\s+not|never|forbidden|should\s+not|cannot|can't|do\s+not)\b/i },
  { id: 'support-drop', pos: /\b(?:supported|recommended|default\s+is|uses)\b|支持|推荐|默认/i, neg: /\b(?:deprecated|removed|unsupported|replaced|no\s+longer\s+support(?:ed)?)\b|弃用|废弃|不再支持|移除/i },
  { id: 'bool-state', pos: /\b(?:is|set\s+to|flag)\s*(?:=|:)?\s*true\b/i, neg: /\b(?:is|set\s+to|flag)\s*(?:=|:)?\s*false\b/i },
]);

const SETTING_KV_REGEX = /\b(k1|k2|b|port|timeout|ttl|ttl_?days|half[-_]?life|limit|max[-_]?limit|version|rank|threshold|workers|batch[-_]?size|lr|learning[-_]?rate)\s*(?:=|:|\bis\b)\s*["'`]?([0-9]+(?:\.[0-9]+){0,2}|true|false|enabled|disabled|yes|no)["'`]?/gi;

const QUARTER_REGEX = /\b(Q[1-4]\s*20\d{2})\b/gi;

function extractSettings(text) {
  const map = new Map();
  const str = scrubSecrets(String(text || '')).text;
  const re = new RegExp(SETTING_KV_REGEX.source, 'gi');
  for (const m of str.matchAll(re)) {
    const key = m[1].toLowerCase().replace(/[-_]/g, '');
    // Ignore tiny single-letter "b" unless explicitly written with "=" or ":"
    if (key === 'b' && !/b\s*[:=]/.test(m[0].toLowerCase())) continue;
    const val = m[2].toLowerCase();
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(val);
  }
  return map;
}

function extractQuarters(text) {
  const set = new Set();
  const re = new RegExp(QUARTER_REGEX.source, 'gi');
  for (const m of String(text || '').matchAll(re)) {
    set.add(m[1].toUpperCase().replace(/\s+/, ' '));
  }
  return set;
}

function stripFencedAndCode(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, ' ');
}

/**
 * Detect factual, policy-polarity, numeric-setting, and target-quarter contradictions.
 */
export function detectContradictions(chunks, { minOverlap = 0.22 } = {}) {
  if (chunks.length < 2) return [];
  const { docs, df } = buildVectors(chunks);
  const meta = docs.map((d) => {
    const plain = stripFencedAndCode(`${d.chunk.heading || ''}\n${d.chunk.text || ''}`);
    const settings = extractSettings(d.chunk.text || '');
    const quarters = extractQuarters(plain);
    const polarity = POLARITY_RULES.map((rule) => ({
      id: rule.id,
      pos: rule.pos.test(plain),
      neg: rule.neg.test(plain),
    }));
    return { ...d, plain, settings, quarters, polarity };
  });

  const contradictions = [];
  const seenKey = new Set();

  for (let i = 0; i < meta.length; i += 1) {
    for (let j = i + 1; j < meta.length; j += 1) {
      const a = meta[i];
      const b = meta[j];
      if (a.chunk.id === b.chunk.id) continue;

      const jac = jaccardSimilarity(a.tokenSet, b.tokenSet);
      const shared = sharedTopTerms(a.tokenSet, b.tokenSet, df, 6);
      const shareTag = (a.chunk.tags || []).some((t) => (b.chunk.tags || []).includes(t));
      const sameCluster = Boolean(a.chunk.cluster && a.chunk.cluster === b.chunk.cluster);
      const topicalOk = jac >= minOverlap || (shared.length >= 3 && (shareTag || sameCluster));
      if (!topicalOk) continue;

      const pushConflict = (item) => {
        const key = `${a.chunk.id}:${b.chunk.id}:${item.kind}:${item.rule}`;
        if (seenKey.has(key)) return;
        seenKey.add(key);
        const olderFirst = Date.parse(a.chunk.date || 0) <= Date.parse(b.chunk.date || 0);
        const newer = olderFirst ? b.chunk : a.chunk;
        contradictions.push({
          id: `cnf_${contradictions.length + 1}`,
          kind: item.kind,
          rule: item.rule,
          severity: item.severity,
          confidence: Number(item.confidence.toFixed(3)),
          topicOverlap: Number(jac.toFixed(3)),
          sharedTerms: shared,
          evidence: item.evidence,
          resolutionHint: `Review newer note "${newer.title}" (${String(newer.date || '').slice(0, 10)}) and reconcile or prune the stale chunk.`,
          chunkA: {
            id: a.chunk.id,
            sourceId: a.chunk.sourceId,
            title: a.chunk.title,
            heading: a.chunk.heading,
            scope: a.chunk.scope,
            date: a.chunk.date,
            excerpt: safeExcerpt(a.chunk.text),
          },
          chunkB: {
            id: b.chunk.id,
            sourceId: b.chunk.sourceId,
            title: b.chunk.title,
            heading: b.chunk.heading,
            scope: b.chunk.scope,
            date: b.chunk.date,
            excerpt: safeExcerpt(b.chunk.text),
          },
        });
      };

      // 1. Numeric / parameter conflicts (high precision)
      for (const [key, valsA] of a.settings.entries()) {
        const valsB = b.settings.get(key);
        if (!valsB) continue;
        const union = new Set([...valsA, ...valsB]);
        if (union.size >= 2) {
          pushConflict({
            kind: 'setting_conflict',
            rule: key,
            severity: 'high',
            confidence: Math.min(0.96, 0.65 + jac * 0.4),
            evidence: `${key}: [${Array.from(valsA).join(', ')}] vs [${Array.from(valsB).join(', ')}]`,
          });
        }
      }

      // 2. Milestone / quarter conflicts
      if (a.quarters.size === 1 && b.quarters.size === 1) {
        const qa = Array.from(a.quarters)[0];
        const qb = Array.from(b.quarters)[0];
        if (qa !== qb && jac >= 0.16) {
          pushConflict({
            kind: 'timeline_conflict',
            rule: 'target_quarter',
            severity: 'medium',
            confidence: Math.min(0.88, 0.5 + jac * 0.5),
            evidence: `Target window differs: "${qa}" vs "${qb}"`,
          });
        }
      }

      // 3. Polarity conflict (one strictly affirmative, the other strictly negative)
      for (let r = 0; r < POLARITY_RULES.length; r += 1) {
        const pa = a.polarity[r];
        const pb = b.polarity[r];
        const opposite = (pa.pos && !pa.neg && pb.neg && !pb.pos) || (pa.neg && !pa.pos && pb.pos && !pb.neg);
        if (opposite && jac >= Math.max(0.24, minOverlap)) {
          pushConflict({
            kind: 'polarity_conflict',
            rule: pa.id,
            severity: pa.id === 'allow-deny' || pa.id === 'bool-state' ? 'high' : 'medium',
            confidence: Math.min(0.92, 0.45 + jac * 0.65),
            evidence: `Opposite stance detected (${pa.id}) over shared terms: ${shared.slice(0, 4).join(', ')}`,
          });
          break;
        }
      }
    }
  }

  contradictions.sort((a, b) => b.confidence - a.confidence || b.topicOverlap - a.topicOverlap);
  return contradictions;
}

/**
 * Cluster chunks deterministically by combined TF-IDF cosine + shared tag affinity.
 */
export function clusterMemories(chunks, { similarityThreshold = 0.2 } = {}) {
  if (!chunks.length) return [];
  const { docs } = buildVectors(chunks);
  const uf = unionFind(chunks.map((c) => c.id));
  const simMatrix = new Map();

  for (let i = 0; i < docs.length; i += 1) {
    for (let j = i + 1; j < docs.length; j += 1) {
      const a = docs[i];
      const b = docs[j];
      const cos = cosineSimilarity(a.vec, b.vec);
      const tagsA = new Set((a.chunk.tags || []).map((t) => t.toLowerCase()));
      const tagsB = new Set((b.chunk.tags || []).map((t) => t.toLowerCase()));
      const tagJac = jaccardSimilarity(tagsA, tagsB);
      const sameSource = a.chunk.sourceId && a.chunk.sourceId === b.chunk.sourceId;
      const affinity = sameSource ? 1 : cos * 0.72 + tagJac * 0.28;
      if (affinity >= similarityThreshold) {
        uf.union(a.chunk.id, b.chunk.id);
        simMatrix.set(`${a.chunk.id}|${b.chunk.id}`, affinity);
        simMatrix.set(`${b.chunk.id}|${a.chunk.id}`, affinity);
      }
    }
  }

  const groups = new Map();
  for (const d of docs) {
    const root = uf.find(d.chunk.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(d);
  }

  const clusters = [];
  let idx = 1;
  for (const members of groups.values()) {
    const tagCount = new Map();
    const termWeights = new Map();
    const scopes = new Set();

    for (const m of members) {
      scopes.add(m.chunk.scope);
      for (const t of m.chunk.tags || []) {
        const clean = String(t).toLowerCase();
        tagCount.set(clean, (tagCount.get(clean) || 0) + 1);
      }
      for (const [term, w] of m.vec.entries()) {
        termWeights.set(term, (termWeights.get(term) || 0) + w);
      }
    }

    const topTags = Array.from(tagCount.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([name]) => name);

    const topTerms = Array.from(termWeights.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([term]) => term);

    // Cohesion = mean pairwise intra-cluster affinity (1.0 for singletons)
    let sumAff = 0;
    let pairCount = 0;
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const key = `${members[i].chunk.id}|${members[j].chunk.id}`;
        sumAff += simMatrix.get(key) || 0;
        pairCount += 1;
      }
    }
    const cohesion = pairCount === 0 ? 1 : sumAff / pairCount;

    // Pick centroid chunk with highest cumulative similarity to peers
    let centroid = members[0].chunk;
    let bestScore = -1;
    for (const m of members) {
      let s = 0;
      for (const other of members) {
        if (other === m) continue;
        s += simMatrix.get(`${m.chunk.id}|${other.chunk.id}`) || 0;
      }
      if (s > bestScore) {
        bestScore = s;
        centroid = m.chunk;
      }
    }

    const label = topTags[0] || members[0].chunk.cluster || topTerms[0] || `cluster-${idx}`;
    clusters.push({
      id: `cls_${idx}`,
      label,
      memberCount: members.length,
      sourceCount: new Set(members.map((m) => m.chunk.sourceId)).size,
      centroidChunkId: centroid.id,
      centroidTitle: centroid.title,
      cohesion: Number(cohesion.toFixed(3)),
      scopes: Array.from(scopes).sort(),
      topTags,
      topTerms,
      memberIds: members.map((m) => m.chunk.id),
    });
    idx += 1;
  }

  clusters.sort((a, b) => b.memberCount - a.memberCount || b.cohesion - a.cohesion);
  const labelCounts = new Map();
  for (const cls of clusters) {
    const count = (labelCounts.get(cls.label) || 0) + 1;
    labelCounts.set(cls.label, count);
    if (count > 1) {
      const alt = cls.topTags.find((t) => t !== cls.label) || cls.topTerms.find((t) => t !== cls.label) || `#${count}`;
      cls.label = `${cls.label} · ${alt}`;
    }
  }
  return clusters;
}

/**
 * Run full privacy-scoped memory health analysis (duplicates, contradictions, clusters).
 */
export function analyzeMemoryHealth(lake, opts = {}) {
  const callerScope = normalizeScope(opts.callerScope || 'project');
  if (!callerScope) {
    return {
      callerScope: null,
      denied: true,
      summary: { visibleChunks: 0, hiddenChunks: lake.chunks.size, duplicatePairs: 0, duplicateGroups: 0, contradictions: 0, clusters: 0 },
      duplicates: [],
      duplicateGroups: [],
      contradictions: [],
      clusters: [],
    };
  }

  const allowRestricted = Boolean(opts.allowRestricted);
  const { visible, hiddenCount } = filterChunksByScope(lake.getAllChunks(), callerScope, { allowRestricted });
  const visibleSources = Array.from(lake.sources.values()).filter((s) =>
    canAccess(callerScope, s.scope, { allowRestricted }),
  );

  const dup = detectDuplicates(visible, {
    threshold: opts.duplicateThreshold !== undefined ? Number(opts.duplicateThreshold) : 0.72,
  });
  const contradictions = detectContradictions(visible, {
    minOverlap: opts.contradictionOverlap !== undefined ? Number(opts.contradictionOverlap) : 0.22,
  });
  const clusters = clusterMemories(visible, {
    similarityThreshold: opts.clusterThreshold !== undefined ? Number(opts.clusterThreshold) : 0.2,
  });

  return {
    callerScope,
    denied: false,
    generatedAt: new Date().toISOString(),
    summary: {
      visibleSources: visibleSources.length,
      visibleChunks: visible.length,
      hiddenChunks: hiddenCount,
      duplicatePairs: dup.pairs.length,
      duplicateGroups: dup.groups.length,
      contradictions: contradictions.length,
      clusters: clusters.length,
    },
    duplicates: dup.pairs,
    duplicateGroups: dup.groups,
    contradictions,
    clusters,
  };
}
