/**
 * Privacy-scoped access control, default-deny policy enforcement,
 * and automatic secret/PII redaction for Memory Atlas.
 *
 * Zero external dependencies. Node >= 20 ESM.
 */

export const SCOPES = Object.freeze([
  'public',
  'project',
  'work',
  'personal',
  'restricted',
]);

export const SCOPE_RANK = Object.freeze({
  public: 0,
  project: 1,
  work: 2,
  personal: 3,
  restricted: 4,
});

export const SCOPE_META = Object.freeze({
  public: {
    label: 'Public',
    description: 'Shareable docs, public notes, and open-source commits.',
    tint: 'mint',
  },
  project: {
    label: 'Project',
    description: 'Repository architecture, specs, and dev logs.',
    tint: 'sky',
  },
  work: {
    label: 'Work',
    description: 'Internal meeting minutes, reviews, and team notes.',
    tint: 'peach',
  },
  personal: {
    label: 'Personal',
    description: 'Private journals, finances, health, and reading notes.',
    tint: 'lavender',
  },
  restricted: {
    label: 'Restricted',
    description: 'High-sensitivity vault records, runbooks, and secrets.',
    tint: 'rose',
  },
});

const SECRET_PATTERNS = Object.freeze([
  {
    type: 'PRIVATE_KEY',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  {
    type: 'API_KEY',
    regex: /\bsk-(?:proj-|ant-|live-|test-|demo-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:API_KEY]',
  },
  {
    type: 'GITHUB_TOKEN',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    type: 'AWS_KEY',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_KEY]',
  },
  {
    type: 'SLACK_TOKEN',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
    replacement: '[REDACTED:SLACK_TOKEN]',
  },
  {
    type: 'JWT',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED:JWT]',
  },
  {
    type: 'BEARER_TOKEN',
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/gi,
    replacement: '$1[REDACTED:TOKEN]',
  },
  {
    type: 'SECRET_ASSIGNMENT',
    regex: /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|webhook[_-]?secret)\s*[:=]\s*["']?)([^\s"',;]{8,})(["']?)/gi,
    replacement: '$1[REDACTED:SECRET]$3',
  },
  {
    type: 'URL_CREDENTIAL',
    regex: /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]*:)([^@\s/]{4,})(@)/gi,
    replacement: '$1[REDACTED:SECRET]$3',
  },
  {
    type: 'EMAIL',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: '[REDACTED:EMAIL]',
  },
  {
    // Avoid matching ISO dates (2026-12-29), semver, or hex hashes.
    type: 'PHONE',
    regex: /(?:^|[\s:(,;])(\+?\d{1,3}[-.\s]\(?\d{3}\)?[-.\s]\d{3,4}[-.\s]\d{4}|\(\d{3}\)\s*\d{3}[-.\s]\d{4}|\+86[-.\s]?1[3-9]\d[-.\s]?\d{4}[-.\s]?\d{4})(?=$|[\s).,;!?])/g,
    replacement: (match, phone) => match.replace(phone, '[REDACTED:PHONE]'),
  },
]);

const SENSITIVE_PATH_REGEX = /(?:^|[/\\])(\.env(?:\.[^/\\]+)?|id_rsa|id_ed25519|credentials(?:\.json)?|secrets?(?:\.[^/\\]+)?|vault(?:\.[^/\\]+)?|.*private[-_]?key.*)$/i;

const HIGH_RISK_SECRET_TYPES = new Set([
  'PRIVATE_KEY',
  'API_KEY',
  'GITHUB_TOKEN',
  'AWS_KEY',
  'SLACK_TOKEN',
  'JWT',
  'BEARER_TOKEN',
  'SECRET_ASSIGNMENT',
  'URL_CREDENTIAL',
]);

/**
 * Normalize a scope string. Returns null for unknown/invalid values (fail closed).
 */
export function normalizeScope(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SCOPE_RANK, cleaned) ? cleaned : null;
}

/**
 * Return the list of scopes visible to callerScope under default-deny policy.
 */
export function allowedScopesFor(callerScope, { allowRestricted = true } = {}) {
  const normalized = normalizeScope(callerScope);
  if (!normalized) return [];
  const maxRank = SCOPE_RANK[normalized];
  return SCOPES.filter((scope) => {
    if (SCOPE_RANK[scope] > maxRank) return false;
    if (scope === 'restricted' && !allowRestricted) return false;
    return true;
  });
}

/**
 * Strict default-deny access check.
 */
export function canAccess(callerScope, targetScope, { allowRestricted = true } = {}) {
  const caller = normalizeScope(callerScope);
  const target = normalizeScope(targetScope);
  if (!caller || !target) return false;
  if (target === 'restricted' && !allowRestricted) return false;
  return SCOPE_RANK[caller] >= SCOPE_RANK[target];
}

/**
 * Verify that an MCP caller's requestedScope does not escalate beyond maxScope.
 */
export function authorizeScopeRequest(maxScope, requestedScope, { allowRestricted = false } = {}) {
  const ceiling = normalizeScope(maxScope);
  if (!ceiling) {
    return {
      allowed: false,
      effectiveScope: null,
      reason: 'Default-deny: missing or invalid caller maxScope.',
    };
  }
  const requested = requestedScope == null || requestedScope === ''
    ? ceiling
    : normalizeScope(requestedScope);
  if (!requested) {
    return {
      allowed: false,
      effectiveScope: null,
      reason: `Default-deny: unknown requested scope "${String(requestedScope)}".`,
    };
  }
  if (SCOPE_RANK[requested] > SCOPE_RANK[ceiling]) {
    return {
      allowed: false,
      effectiveScope: null,
      reason: `Access denied: caller scope "${ceiling}" cannot escalate to "${requested}".`,
    };
  }
  if (requested === 'restricted' && !allowRestricted) {
    return {
      allowed: false,
      effectiveScope: null,
      reason: 'Access denied: restricted vault access is disabled for this MCP client.',
    };
  }
  return {
    allowed: true,
    effectiveScope: requested,
    reason: null,
  };
}

/**
 * Scrub secrets and PII from text before exposing to MCP clients or UI previews.
 */
export function scrubSecrets(input) {
  const source = typeof input === 'string' ? input : String(input ?? '');
  let text = source;
  const counts = new Map();

  for (const pattern of SECRET_PATTERNS) {
    const flags = pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`;
    const re = new RegExp(pattern.regex.source, flags);
    let hits = 0;
    text = text.replace(re, (...args) => {
      hits += 1;
      if (typeof pattern.replacement === 'function') {
        return pattern.replacement(...args);
      }
      return pattern.replacement.replace(/\$(\d+)/g, (_, groupIndex) => args[Number(groupIndex)] ?? '');
    });
    if (hits > 0) {
      counts.set(pattern.type, (counts.get(pattern.type) || 0) + hits);
    }
  }

  const redactions = Array.from(counts.entries()).map(([type, count]) => ({ type, count }));
  const totalRedactions = redactions.reduce((sum, item) => sum + item.count, 0);
  return {
    text,
    redactions,
    totalRedactions,
    hasSecrets: redactions.some((item) => HIGH_RISK_SECRET_TYPES.has(item.type)),
  };
}

/**
 * Detect whether raw text or filename contains sensitive signals.
 */
export function detectSensitivity(text, filename = '') {
  const scrubbed = scrubSecrets(text);
  const sensitivePath = SENSITIVE_PATH_REGEX.test(String(filename || ''));
  return {
    hasSecrets: scrubbed.hasSecrets || sensitivePath,
    sensitivePath,
    redactions: scrubbed.redactions,
    totalRedactions: scrubbed.totalRedactions,
    recommendedScope: sensitivePath || scrubbed.hasSecrets ? 'restricted' : null,
  };
}

/**
 * Filter chunks by caller scope, returning visible chunks and hidden count.
 */
export function filterChunksByScope(chunks, callerScope, opts = {}) {
  const visible = [];
  let hiddenCount = 0;
  for (const chunk of chunks) {
    if (canAccess(callerScope, chunk.scope, opts)) {
      visible.push(chunk);
    } else {
      hiddenCount += 1;
    }
  }
  return { visible, hiddenCount };
}

/**
 * Present a chunk safely for external consumers (always scrubs when scrub !== false).
 */
export function sanitizeChunk(chunk, { scrub = true } = {}) {
  if (!scrub) {
    return {
      ...chunk,
      redactions: chunk.redactions || [],
      totalRedactions: chunk.totalRedactions || 0,
      scrubbed: false,
    };
  }
  const textResult = scrubSecrets(chunk.text);
  const titleResult = scrubSecrets(chunk.title);
  const headingResult = chunk.heading ? scrubSecrets(chunk.heading) : { text: '', redactions: [], totalRedactions: 0 };
  const merged = new Map();
  for (const item of [...textResult.redactions, ...titleResult.redactions, ...headingResult.redactions]) {
    merged.set(item.type, (merged.get(item.type) || 0) + item.count);
  }
  const redactions = Array.from(merged.entries()).map(([type, count]) => ({ type, count }));
  const totalRedactions = redactions.reduce((sum, item) => sum + item.count, 0);
  return {
    ...chunk,
    title: titleResult.text,
    heading: headingResult.text || chunk.heading,
    text: textResult.text,
    redactions,
    totalRedactions,
    scrubbed: true,
  };
}

/**
 * Resolve a caller scope policy from a token label for the MCP simulator / CLI.
 */
export function resolveCallerToken(tokenMap, token) {
  if (!token || !tokenMap || typeof tokenMap !== 'object') return null;
  const entry = tokenMap[token];
  if (!entry) return null;
  const maxScope = normalizeScope(entry.scope);
  if (!maxScope) return null;
  return {
    id: token,
    name: entry.name || token,
    maxScope,
    allowRestricted: Boolean(entry.allowRestricted),
  };
}

export const DEMO_TOKENS = Object.freeze({
  'tok-public-reader': { name: 'Public Docs Agent', scope: 'public', allowRestricted: false },
  'tok-project-coder': { name: 'Project Coding Agent', scope: 'project', allowRestricted: false },
  'tok-work-assistant': { name: 'Work Sync Assistant', scope: 'work', allowRestricted: false },
  'tok-personal-companion': { name: 'Personal Memory Agent', scope: 'personal', allowRestricted: false },
  'tok-vault-admin': { name: 'Local Vault Auditor', scope: 'restricted', allowRestricted: true },
});
