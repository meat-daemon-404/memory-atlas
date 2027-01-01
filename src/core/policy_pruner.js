/**
 * memory-atlas v3.0 — Declarative Privacy-Policy Redactor & TTL/Decay Pruner
 *
 * Guarantees:
 * - Zero external dependencies (pure Node >= 20 ESM).
 * - Malformed custom regex rules safely degrade to literal substring matching.
 * - Default-safe pruning: dryRun is true unless explicitly set to false.
 * - Evergreen/pinned tags are preserved unless force=true.
 */

import {
  canAccess,
  normalizeScope,
  scrubSecrets,
  SCOPES,
} from './privacy.js';
import { resolveLinks } from './ingestor.js';

export const DEFAULT_PRIVACY_POLICY = Object.freeze({
  version: '3.0',
  defaultHalfLifeDays: 90,
  minDecayScore: 0.05,
  evergreenTags: ['evergreen', 'pinned', 'manifesto', 'policy', 'spec'],
  blockedTags: ['ephemeral', 'do-not-export'],
  denyTerms: [],
  redactPatterns: [],
  promoteScopeByTag: {
    secret: 'restricted',
    vault: 'restricted',
    credential: 'restricted',
    private: 'personal',
    journal: 'personal',
  },
  scopes: {
    public: { ttlDays: null, halfLifeDays: 180, allowExternalMcp: true, redactPii: true },
    project: { ttlDays: 365, halfLifeDays: 120, allowExternalMcp: true, redactPii: true },
    work: { ttlDays: 180, halfLifeDays: 90, allowExternalMcp: true, redactPii: true },
    personal: { ttlDays: 730, halfLifeDays: 150, allowExternalMcp: false, redactPii: true },
    restricted: { ttlDays: 30, halfLifeDays: 45, allowExternalMcp: false, redactPii: true },
  },
});

function escapeRegexLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileRulePattern(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const rawPattern = rule.pattern ?? rule.match ?? '';
  if (!rawPattern || typeof rawPattern !== 'string') return null;
  const type = String(rule.type || 'POLICY_REDACT').toUpperCase().replace(/[^A-Z0-9_]/g, '_') || 'POLICY_REDACT';
  const replacement = typeof rule.replacement === 'string' && rule.replacement
    ? rule.replacement
    : `[REDACTED:${type}]`;
  const isLiteral = rule.literal === true;
  const flags = typeof rule.flags === 'string'
    ? (rule.flags.includes('g') ? rule.flags : `${rule.flags}g`)
    : 'gi';

  if (isLiteral) {
    return {
      name: String(rule.name || type),
      type,
      regex: new RegExp(escapeRegexLiteral(rawPattern), flags),
      replacement,
      degradedToLiteral: false,
    };
  }
  try {
    return {
      name: String(rule.name || type),
      type,
      regex: new RegExp(rawPattern, flags),
      replacement,
      degradedToLiteral: false,
    };
  } catch {
    return {
      name: String(rule.name || type),
      type,
      regex: new RegExp(escapeRegexLiteral(rawPattern), 'gi'),
      replacement,
      degradedToLiteral: true,
    };
  }
}

/**
 * Validate and compile a privacy policy object, falling back safely on bad fields.
 */
export function compilePrivacyPolicy(overrides = {}) {
  const input = overrides && typeof overrides === 'object' ? overrides : {};
  const warnings = [];

  const defaultHalfLifeDays = Number.isFinite(Number(input.defaultHalfLifeDays)) && Number(input.defaultHalfLifeDays) > 0
    ? Number(input.defaultHalfLifeDays)
    : DEFAULT_PRIVACY_POLICY.defaultHalfLifeDays;

  const minDecayScore = Number.isFinite(Number(input.minDecayScore))
    ? Math.max(0, Math.min(1, Number(input.minDecayScore)))
    : DEFAULT_PRIVACY_POLICY.minDecayScore;

  const evergreenTags = Array.isArray(input.evergreenTags)
    ? input.evergreenTags.map((t) => String(t).trim().replace(/^#/, '').toLowerCase()).filter(Boolean)
    : [...DEFAULT_PRIVACY_POLICY.evergreenTags];

  const blockedTags = Array.isArray(input.blockedTags)
    ? input.blockedTags.map((t) => String(t).trim().replace(/^#/, '').toLowerCase()).filter(Boolean)
    : [...DEFAULT_PRIVACY_POLICY.blockedTags];

  const denyTerms = Array.isArray(input.denyTerms)
    ? input.denyTerms.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    : [];

  const rawPromote = {
    ...DEFAULT_PRIVACY_POLICY.promoteScopeByTag,
    ...(input.promoteScopeByTag && typeof input.promoteScopeByTag === 'object' ? input.promoteScopeByTag : {}),
  };
  const promoteScopeByTag = {};
  for (const [tag, scope] of Object.entries(rawPromote)) {
    const cleanTag = String(tag).trim().replace(/^#/, '').toLowerCase();
    const norm = normalizeScope(scope);
    if (!cleanTag || !norm) {
      warnings.push(`Ignored invalid promoteScopeByTag entry "${tag}" -> "${scope}".`);
      continue;
    }
    promoteScopeByTag[cleanTag] = norm;
  }

  const scopes = {};
  for (const scope of SCOPES) {
    const base = DEFAULT_PRIVACY_POLICY.scopes[scope];
    const custom = input.scopes && typeof input.scopes === 'object' ? input.scopes[scope] : null;
    const ttlRaw = custom && Object.prototype.hasOwnProperty.call(custom, 'ttlDays') ? custom.ttlDays : base.ttlDays;
    const ttlDays = ttlRaw === null || ttlRaw === undefined
      ? null
      : (Number.isFinite(Number(ttlRaw)) && Number(ttlRaw) > 0 ? Number(ttlRaw) : base.ttlDays);
    const hlRaw = custom && custom.halfLifeDays !== undefined ? Number(custom.halfLifeDays) : base.halfLifeDays;
    const halfLifeDays = Number.isFinite(hlRaw) && hlRaw > 0 ? hlRaw : base.halfLifeDays;
    scopes[scope] = {
      ttlDays,
      halfLifeDays,
      allowExternalMcp: custom && typeof custom.allowExternalMcp === 'boolean'
        ? custom.allowExternalMcp
        : base.allowExternalMcp,
      redactPii: custom && typeof custom.redactPii === 'boolean'
        ? custom.redactPii
        : base.redactPii,
    };
  }

  const compiledPatterns = [];
  if (Array.isArray(input.redactPatterns)) {
    for (const rule of input.redactPatterns) {
      const compiled = compileRulePattern(rule);
      if (!compiled) {
        warnings.push('Ignored empty or invalid redactPatterns rule.');
        continue;
      }
      if (compiled.degradedToLiteral) {
        warnings.push(`Malformed regex in rule "${compiled.name}"; degraded to literal match.`);
      }
      compiledPatterns.push(compiled);
    }
  }

  return {
    version: '3.0',
    defaultHalfLifeDays,
    minDecayScore,
    evergreenTags,
    blockedTags,
    denyTerms,
    promoteScopeByTag,
    scopes,
    redactPatterns: compiledPatterns,
    warnings,
  };
}

/**
 * Serialize a compiled policy cleanly for JSON APIs/MCP resources.
 */
export function describePrivacyPolicy(policy) {
  const compiled = policy && policy.redactPatterns ? policy : compilePrivacyPolicy(policy);
  return {
    version: compiled.version,
    defaultHalfLifeDays: compiled.defaultHalfLifeDays,
    minDecayScore: compiled.minDecayScore,
    evergreenTags: compiled.evergreenTags,
    blockedTags: compiled.blockedTags,
    denyTerms: compiled.denyTerms,
    promoteScopeByTag: compiled.promoteScopeByTag,
    scopes: compiled.scopes,
    redactPatterns: compiled.redactPatterns.map((p) => ({
      name: p.name,
      type: p.type,
      source: p.regex.source,
      replacement: p.replacement,
      degradedToLiteral: p.degradedToLiteral,
    })),
    warnings: compiled.warnings,
  };
}

/**
 * Apply baseline secret scrubber PLUS declarative policy redact patterns.
 */
export function applyPolicyToText(input, policy = null) {
  const compiled = policy && policy.redactPatterns ? policy : compilePrivacyPolicy(policy);
  const base = scrubSecrets(input);
  let text = base.text;
  const counts = new Map();
  const matchedRules = [];

  for (const item of base.redactions) {
    counts.set(item.type, (counts.get(item.type) || 0) + item.count);
  }

  for (const rule of compiled.redactPatterns) {
    const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`;
    const re = new RegExp(rule.regex.source, flags);
    let hits = 0;
    text = text.replace(re, () => {
      hits += 1;
      return rule.replacement;
    });
    if (hits > 0) {
      counts.set(rule.type, (counts.get(rule.type) || 0) + hits);
      matchedRules.push(rule.name);
    }
  }

  const redactions = Array.from(counts.entries()).map(([type, count]) => ({ type, count }));
  const totalRedactions = redactions.reduce((sum, item) => sum + item.count, 0);
  return {
    text,
    redactions,
    totalRedactions,
    matchedRules,
    hasSecrets: base.hasSecrets || matchedRules.length > 0,
  };
}

/**
 * Evaluate a single chunk against a privacy policy for a target channel.
 */
export function applyPrivacyPolicy(chunk, policy = null, { channel = 'mcp' } = {}) {
  const compiled = policy && policy.redactPatterns ? policy : compilePrivacyPolicy(policy);
  const tags = (chunk.tags || []).map((t) => String(t).toLowerCase().replace(/^#/, ''));
  const scopeRule = compiled.scopes[chunk.scope] || compiled.scopes.project;

  // Check external MCP scope policy
  if (channel === 'mcp-external' && scopeRule && !scopeRule.allowExternalMcp) {
    return {
      action: 'deny',
      reason: `Policy blocks scope "${chunk.scope}" on external MCP channel.`,
      chunk: null,
      redactionsApplied: 0,
      matchedRules: [`scope:${chunk.scope}`],
    };
  }

  // Blocked tag gate
  const blockedHit = tags.find((t) => compiled.blockedTags.includes(t));
  if (blockedHit) {
    return {
      action: 'deny',
      reason: `Policy blocked tag #${blockedHit}.`,
      chunk: null,
      redactionsApplied: 0,
      matchedRules: [`blockedTag:${blockedHit}`],
    };
  }

  // Deny terms gate
  const lowerAll = `${chunk.title || ''} ${chunk.heading || ''} ${chunk.text || ''}`.toLowerCase();
  const denyTermHit = compiled.denyTerms.find((term) => term && lowerAll.includes(term));
  if (denyTermHit) {
    return {
      action: 'deny',
      reason: `Policy matched denied term "${denyTermHit}".`,
      chunk: null,
      redactionsApplied: 0,
      matchedRules: [`denyTerm:${denyTermHit}`],
    };
  }

  // Tag-based scope promotion hint
  let recommendedScope = chunk.scope;
  const scopeOrder = { public: 0, project: 1, work: 2, personal: 3, restricted: 4 };
  for (const tag of tags) {
    const promoted = compiled.promoteScopeByTag[tag];
    if (promoted && (scopeOrder[promoted] ?? 0) > (scopeOrder[recommendedScope] ?? 0)) {
      recommendedScope = promoted;
    }
  }

  const textRes = applyPolicyToText(chunk.text, compiled);
  const titleRes = applyPolicyToText(chunk.title, compiled);
  const headingRes = chunk.heading ? applyPolicyToText(chunk.heading, compiled) : { text: '', redactions: [], totalRedactions: 0, matchedRules: [] };

  const merged = new Map();
  for (const item of [...textRes.redactions, ...titleRes.redactions, ...headingRes.redactions]) {
    merged.set(item.type, (merged.get(item.type) || 0) + item.count);
  }
  const redactions = Array.from(merged.entries()).map(([type, count]) => ({ type, count }));
  const totalRedactions = redactions.reduce((sum, item) => sum + item.count, 0);
  const matchedRules = Array.from(new Set([...textRes.matchedRules, ...titleRes.matchedRules, ...headingRes.matchedRules]));

  return {
    action: totalRedactions > 0 ? 'redact' : 'allow',
    reason: null,
    recommendedScope,
    redactionsApplied: totalRedactions,
    matchedRules,
    chunk: {
      ...chunk,
      title: titleRes.text,
      heading: headingRes.text || chunk.heading,
      text: textRes.text,
      redactions,
      totalRedactions,
      scrubbed: true,
    },
  };
}

/**
 * Compute retention/decay metrics for a chunk at timestamp `now`.
 */
export function computeRetentionScore(chunk, { now = Date.now(), policy = null, ttlOverrides = null } = {}) {
  const compiled = policy && policy.redactPatterns ? policy : compilePrivacyPolicy(policy);
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const chunkMs = Date.parse(chunk.date || '');
  const ageDays = Number.isFinite(chunkMs) && Number.isFinite(nowMs)
    ? Math.max(0, (nowMs - chunkMs) / 86400000)
    : 0;

  const scopeCfg = compiled.scopes[chunk.scope] || compiled.scopes.project;
  const halfLifeDays = scopeCfg.halfLifeDays || compiled.defaultHalfLifeDays || 90;
  const ttlDays = ttlOverrides && Object.prototype.hasOwnProperty.call(ttlOverrides, chunk.scope)
    ? ttlOverrides[chunk.scope]
    : scopeCfg.ttlDays;

  const decayScore = Math.exp((-ageDays * Math.LN2) / Math.max(1, halfLifeDays));
  const tags = (chunk.tags || []).map((t) => String(t).toLowerCase().replace(/^#/, ''));
  const evergreen = tags.some((t) => compiled.evergreenTags.includes(t));
  const blocked = tags.find((t) => compiled.blockedTags.includes(t)) || null;
  const expired = ttlDays !== null && Number.isFinite(Number(ttlDays)) && ageDays > Number(ttlDays);

  return {
    ageDays: Number(ageDays.toFixed(2)),
    halfLifeDays,
    ttlDays: ttlDays ?? null,
    decayScore: Number(decayScore.toFixed(4)),
    evergreen,
    blockedTag: blocked,
    expired,
  };
}

/**
 * Plan TTL/decay pruning over a MemoryLake without mutating it.
 */
export function planPrune(lake, opts = {}) {
  const compiled = opts.policy && opts.policy.redactPatterns
    ? opts.policy
    : compilePrivacyPolicy(opts.policy);
  const now = opts.now ?? Date.now();
  const minDecayScore = opts.minDecayScore !== undefined
    ? Number(opts.minDecayScore)
    : compiled.minDecayScore;
  const force = Boolean(opts.force);
  const callerScope = opts.callerScope ? normalizeScope(opts.callerScope) : null;
  const allowRestricted = opts.allowRestricted !== false;
  const excludeSet = new Set(
    (opts.excludeTags || []).map((t) => String(t).trim().replace(/^#/, '').toLowerCase()).filter(Boolean),
  );

  const pruneCandidates = [];
  const kept = [];
  const summaryByScope = Object.fromEntries(SCOPES.map((s) => [s, { kept: 0, prune: 0 }]));
  const reasonCounts = {
    TTL_EXPIRED: 0,
    DECAY_BELOW_THRESHOLD: 0,
    BLOCKED_TAG: 0,
    EMPTY_CONTENT: 0,
  };

  let estimatedCharsSaved = 0;

  for (const chunk of lake.getAllChunks()) {
    if (callerScope && !canAccess(callerScope, chunk.scope, { allowRestricted })) {
      continue;
    }
    const tags = (chunk.tags || []).map((t) => String(t).toLowerCase().replace(/^#/, ''));
    const retention = computeRetentionScore(chunk, {
      now,
      policy: compiled,
      ttlOverrides: opts.ttlOverrides || null,
    });

    const isExcluded = tags.some((t) => excludeSet.has(t));
    const reasons = [];

    if (!String(chunk.text || '').trim()) {
      reasons.push('EMPTY_CONTENT');
    }
    if (retention.blockedTag && (!isExcluded || force)) {
      reasons.push('BLOCKED_TAG');
    }
    if (retention.expired && (!retention.evergreen || force) && !isExcluded) {
      reasons.push('TTL_EXPIRED');
    }
    if (retention.decayScore < minDecayScore && (!retention.evergreen || force) && !isExcluded) {
      reasons.push('DECAY_BELOW_THRESHOLD');
    }

    if (reasons.length > 0) {
      for (const r of reasons) reasonCounts[r] = (reasonCounts[r] || 0) + 1;
      summaryByScope[chunk.scope].prune += 1;
      estimatedCharsSaved += Number(chunk.charCount || String(chunk.text || '').length);
      pruneCandidates.push({
        chunkId: chunk.id,
        sourceId: chunk.sourceId,
        title: chunk.title,
        heading: chunk.heading,
        scope: chunk.scope,
        sourceType: chunk.sourceType,
        date: chunk.date,
        reasons,
        ageDays: retention.ageDays,
        ttlDays: retention.ttlDays,
        decayScore: retention.decayScore,
        evergreen: retention.evergreen,
      });
    } else {
      summaryByScope[chunk.scope].kept += 1;
      kept.push({
        chunkId: chunk.id,
        scope: chunk.scope,
        ageDays: retention.ageDays,
        decayScore: retention.decayScore,
        evergreen: retention.evergreen,
      });
    }
  }

  return {
    evaluated: pruneCandidates.length + kept.length,
    keepCount: kept.length,
    pruneCount: pruneCandidates.length,
    minDecayScore,
    now: new Date(typeof now === 'number' ? now : Date.parse(now)).toISOString(),
    reasonCounts,
    summaryByScope,
    estimatedCharsSaved,
    pruneCandidates: pruneCandidates.sort((a, b) => a.decayScore - b.decayScore || b.ageDays - a.ageDays),
  };
}

/**
 * Execute TTL/decay pruning against a MemoryLake.
 * Defaults to `dryRun: true` so callers must explicitly pass `dryRun: false` to mutate.
 */
export function pruneLake(lake, opts = {}) {
  const dryRun = opts.dryRun !== false;
  const plan = planPrune(lake, opts);

  if (dryRun || plan.pruneCount === 0) {
    return {
      ...plan,
      dryRun,
      prunedChunks: 0,
      prunedSources: 0,
      saved: false,
    };
  }

  const removeIds = new Set(plan.pruneCandidates.map((c) => c.chunkId));
  let prunedChunks = 0;
  for (const id of removeIds) {
    if (lake.chunks.delete(id)) prunedChunks += 1;
  }

  let prunedSources = 0;
  for (const [srcId, src] of Array.from(lake.sources.entries())) {
    const remainingIds = (src.chunkIds || []).filter((cid) => lake.chunks.has(cid));
    if (remainingIds.length === 0) {
      lake.sources.delete(srcId);
      prunedSources += 1;
    } else if (remainingIds.length !== src.chunkIds.length) {
      lake.sources.set(srcId, {
        ...src,
        chunkIds: remainingIds,
        chunkCount: remainingIds.length,
      });
    }
  }

  lake.edges = resolveLinks(Array.from(lake.sources.values()));
  lake.updatedAt = new Date().toISOString();

  let saved = false;
  if (opts.save !== false && lake.lakeFile) {
    saved = lake.save();
  }

  lake.audit.record({
    channel: opts.channel || 'cli',
    client: opts.client || 'memory-pruner',
    tool: 'memory_prune',
    callerScope: opts.callerScope || 'restricted',
    requestedScope: opts.callerScope || 'restricted',
    target: `minDecay=${plan.minDecayScore}`,
    decision: 'allow',
    reason: `Pruned ${prunedChunks} chunk(s), ${prunedSources} orphaned source(s).`,
    resultCount: prunedChunks,
    redactionsApplied: 0,
  });

  return {
    ...plan,
    dryRun: false,
    prunedChunks,
    prunedSources,
    saved,
  };
}
