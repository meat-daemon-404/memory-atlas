import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLake } from '../src/core/index.js';
import { loadDemoLake } from '../src/core/demo_data.js';
import {
  compilePrivacyPolicy,
  describePrivacyPolicy,
  applyPolicyToText,
  applyPrivacyPolicy,
  computeRetentionScore,
  planPrune,
  pruneLake,
} from '../src/core/policy_pruner.js';

test('compilePrivacyPolicy validates defaults and records warnings for bad promoteScopeByTag entries', () => {
  const policy = compilePrivacyPolicy({
    minDecayScore: 1.5, // clamps to 1
    promoteScopeByTag: { finance: 'invalid_scope', legal: 'restricted' },
  });
  assert.equal(policy.minDecayScore, 1);
  assert.equal(policy.promoteScopeByTag.legal, 'restricted');
  assert.equal(policy.promoteScopeByTag.finance, undefined);
  assert.ok(policy.warnings.length >= 1);
  const desc = describePrivacyPolicy(policy);
  assert.equal(desc.version, '3.0');
  assert.ok(Array.isArray(desc.evergreenTags));
});

test('compilePrivacyPolicy degrades malformed regex rule to literal match without crashing', () => {
  const policy = compilePrivacyPolicy({
    redactPatterns: [
      { name: 'bad-re', type: 'CUSTOM', pattern: '[unclosed(group', replacement: '[REDACTED:BAD]' },
    ],
  });
  assert.equal(policy.redactPatterns.length, 1);
  assert.equal(policy.redactPatterns[0].degradedToLiteral, true);
  assert.ok(policy.warnings.some((w) => w.includes('degraded to literal')));

  const out = applyPolicyToText('contains [unclosed(group literal here', policy);
  assert.match(out.text, /\[REDACTED:BAD\]/);
  assert.equal(out.matchedRules.includes('bad-re'), true);
});

test('applyPolicyToText combines baseline secret scrubber with custom declarative rules', () => {
  const policy = compilePrivacyPolicy({
    redactPatterns: [
      { name: 'project-codename', type: 'CODENAME', pattern: 'PROJECT-[A-Z0-9]{4}', replacement: '[REDACTED:CODENAME]' },
    ],
  });
  const res = applyPolicyToText('Codename PROJECT-X9B2 key sk-demo-0000FAKE1234567890abcdef mail dev@example.invalid', policy);
  assert.doesNotMatch(res.text, /PROJECT-X9B2/);
  assert.doesNotMatch(res.text, /sk-demo-0000FAKE/);
  assert.doesNotMatch(res.text, /dev@example\.invalid/);
  assert.match(res.text, /\[REDACTED:CODENAME\]/);
  assert.match(res.text, /\[REDACTED:API_KEY\]/);
  assert.match(res.text, /\[REDACTED:EMAIL\]/);
  assert.ok(res.totalRedactions >= 3);
});

test('applyPrivacyPolicy blocks external MCP personal/restricted scopes and honors blockedTags', () => {
  const policy = compilePrivacyPolicy({ blockedTags: ['ephemeral'] });
  const deniedExternal = applyPrivacyPolicy(
    { title: 'Diary', text: 'Private note', scope: 'personal', tags: [] },
    policy,
    { channel: 'mcp-external' },
  );
  assert.equal(deniedExternal.action, 'deny');

  const deniedTag = applyPrivacyPolicy(
    { title: 'Temp', text: 'Scratchpad', scope: 'public', tags: ['ephemeral'] },
    policy,
    { channel: 'mcp' },
  );
  assert.equal(deniedTag.action, 'deny');
  assert.match(deniedTag.reason, /ephemeral/);
});

test('applyPrivacyPolicy denies chunks containing denyTerms and promotes scope by tag', () => {
  const policy = compilePrivacyPolicy({
    denyTerms: ['do-not-share'],
    promoteScopeByTag: { payroll: 'restricted' },
  });
  const blocked = applyPrivacyPolicy(
    { title: 'Note', text: 'Internal marker DO-NOT-SHARE here', scope: 'project', tags: [] },
    policy,
  );
  assert.equal(blocked.action, 'deny');

  const promoted = applyPrivacyPolicy(
    { title: 'Salary sheet', text: 'Annual review numbers', scope: 'work', tags: ['payroll'] },
    policy,
  );
  assert.equal(promoted.action, 'allow');
  assert.equal(promoted.recommendedScope, 'restricted');
});

test('computeRetentionScore halves score at halfLifeDays and flags TTL expiry and evergreen tags', () => {
  const policy = compilePrivacyPolicy({
    scopes: {
      restricted: { ttlDays: 30, halfLifeDays: 45, allowExternalMcp: false, redactPii: true },
    },
  });
  const now = Date.parse('2027-01-15T00:00:00Z');
  const fortyFiveDaysAgo = new Date(now - 45 * 86400000).toISOString();
  const res = computeRetentionScore(
    { scope: 'restricted', date: fortyFiveDaysAgo, tags: ['incident'] },
    { now, policy },
  );
  assert.ok(Math.abs(res.decayScore - 0.5) < 0.01);
  assert.equal(res.expired, true);
  assert.equal(res.evergreen, false);

  const eg = computeRetentionScore(
    { scope: 'restricted', date: fortyFiveDaysAgo, tags: ['evergreen'] },
    { now, policy },
  );
  assert.equal(eg.evergreen, true);
});

test('planPrune is pure dry-run and preserves evergreen chunks unless force=true', () => {
  const lake = new MemoryLake({ autoLoad: false });
  lake.ingestDocument({
    filename: 'old-temp.md',
    scope: 'restricted',
    date: '2025-01-01T00:00:00Z',
    text: '# Old Secret Note\nTemporary incident notes.',
  });
  lake.ingestDocument({
    filename: 'evergreen-policy.md',
    scope: 'restricted',
    date: '2025-01-01T00:00:00Z',
    tags: ['evergreen'],
    text: '# Evergreen Policy\nPermanent rules.',
  });
  const before = lake.chunks.size;
  const plan = planPrune(lake, { now: '2027-01-01T00:00:00Z', minDecayScore: 0.1 });
  assert.equal(lake.chunks.size, before);
  assert.equal(plan.pruneCount, 1);
  assert.equal(plan.pruneCandidates[0].title, 'Old Secret Note');

  const forced = planPrune(lake, { now: '2027-01-01T00:00:00Z', minDecayScore: 0.1, force: true });
  assert.equal(forced.pruneCount, 2);
});

test('pruneLake defaults to dryRun=true and mutates lake cleanly when dryRun=false', () => {
  const lake = new MemoryLake({ autoLoad: false });
  lake.ingestDocument({
    filename: 'old-ephemeral.md',
    scope: 'work',
    date: '2024-06-01T00:00:00Z',
    tags: ['ephemeral'],
    text: '# Old Ephemeral\nTemporary log.',
  });
  lake.ingestDocument({
    filename: 'fresh-note.md',
    scope: 'public',
    date: '2026-12-28T00:00:00Z',
    text: '# Fresh Note\nActive content.',
  });

  const dry = pruneLake(lake, { now: '2027-01-01T00:00:00Z' });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.prunedChunks, 0);
  assert.equal(lake.chunks.size, 2);

  const applied = pruneLake(lake, { now: '2027-01-01T00:00:00Z', dryRun: false });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.prunedChunks, 1);
  assert.equal(applied.prunedSources, 1);
  assert.equal(lake.chunks.size, 1);
  assert.equal(lake.sources.size, 1);
  assert.ok(lake.audit.entries.some((e) => e.tool === 'memory_prune'));
});

test('planPrune honors callerScope so project cannot inspect restricted prune candidates', () => {
  const lake = new MemoryLake({ autoLoad: false });
  loadDemoLake(lake);
  const projPlan = planPrune(lake, {
    callerScope: 'project',
    allowRestricted: false,
    now: '2028-01-01T00:00:00Z',
    minDecayScore: 0.99,
  });
  assert.ok(projPlan.pruneCandidates.every((c) => ['public', 'project'].includes(c.scope)));
});
