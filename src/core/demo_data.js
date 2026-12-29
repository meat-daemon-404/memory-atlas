/**
 * Built-in realistic synthetic demo footprint lake for Memory Atlas.
 * ZERO real personal secrets — all credentials/emails/phones use RFC 2606 /
 * synthetic 555-01xx / DEMO placeholders so the secret scrubber can be
 * demonstrated safely out of the box.
 */

export const DEMO_DOCUMENTS = Object.freeze([
  {
    filename: 'architecture/memory-atlas-manifesto.md',
    sourceType: 'markdown',
    scope: 'public',
    cluster: 'architecture',
    date: '2026-12-27T10:15:00.000Z',
    text: `---
title: Memory Atlas Manifesto
date: 2026-12-27
scope: public
tags: [local-first, mcp, privacy, architecture]
cluster: architecture
---

# Memory Atlas Manifesto

Modern coding agents want broad context, yet dumping an entire laptop into cloud vector databases breaks trust immediately. **Memory Atlas** flips the default: index locally, address every document by content hash, and expose only a **privacy-scoped read-only MCP** boundary.

## Three Core Invariants

1. **Zero external dependencies**: pure Node.js ESM runs offline on any laptop without Python toolchains or cloud APIs.
2. **Default-deny scopes**: every record belongs to \`public\`, \`project\`, \`work\`, \`personal\`, or \`restricted\`. A token scoped to \`project\` never sees higher layers.
3. **Automatic secret scrubbing**: API keys, bearer tokens, emails, and phones are redacted before leaving the local lake.

Connected specs: [[BM25 Hybrid Ranking Design]], [[Privacy Scope Policy]], and [[MCP Read-Only Server Spec]].
#knowledge-graph #zero-deps
`,
  },
  {
    filename: 'notes/bm25-hybrid-ranking.md',
    sourceType: 'markdown',
    scope: 'public',
    cluster: 'search',
    date: '2026-12-24T14:20:00.000Z',
    text: `---
title: BM25 Hybrid Ranking Design
date: 2026-12-24
scope: public
tags: [bm25, search, ranking, cjk]
cluster: search
---

# BM25 Hybrid Ranking Design

For personal footprint lakes under 50,000 chunks, lexical Okapi BM25 with smart structural boosts beats heavy embedding pipelines on latency, determinism, and debuggability.

## Scoring Formula

Each authorized chunk receives:
- **BM25 base** (\`k1 = 1.5\`, \`b = 0.75\`) computed strictly over the caller's accessible slice so inverse document frequency never leaks restricted term counts.
- **Title & heading boost** (\`+0.65\` per matching term).
- **Tag boost** (\`+0.90\` per exact tag match).
- **Quoted phrase boost** (\`+2.20\` for exact phrase hits like \`"privacy scope"\`).
- **Recency decay** (90-day half-life exponential curve capped at \`0.45\`).

Cross-references: [[Memory Atlas Manifesto]] and [[search-index.js Summary]].
#information-retrieval
`,
  },
  {
    filename: 'specs/privacy-scope-policy.md',
    sourceType: 'markdown',
    scope: 'project',
    cluster: 'privacy',
    date: '2026-12-26T09:00:00.000Z',
    text: `---
title: Privacy Scope Policy
date: 2026-12-26
scope: project
tags: [privacy, security, mcp, policy]
cluster: privacy
---

# Privacy Scope Policy

Memory Atlas enforces monotonic five-tier privacy scopes:

- \`public\` (rank 0): open documentation and public commits.
- \`project\` (rank 1): repo architecture, dev logs, and local design notes.
- \`work\` (rank 2): internal sprint syncs, reviews, and partner contacts.
- \`personal\` (rank 3): private journals, finances, reading reflections.
- \`restricted\` (rank 4): incident runbooks, credentials metadata, high-risk vault records.

## Escalation Rejection

When an MCP agent calls \`memory_search\` with \`scope: "personal"\` while bound to a \`project\` token, the server fails closed with \`SCOPE_DENIED\` and appends the denial to \`audit.jsonl\`. Related: [[MCP Read-Only Server Spec]] and [[Agent Security Checklist]].
`,
  },
  {
    filename: 'specs/mcp-readonly-server.md',
    sourceType: 'markdown',
    scope: 'project',
    cluster: 'mcp',
    date: '2026-12-28T16:40:00.000Z',
    text: `---
title: MCP Read-Only Server Spec
date: 2026-12-28
scope: project
tags: [mcp, json-rpc, stdio, audit]
cluster: mcp
---

# MCP Read-Only Server Spec

The stdio transport implements JSON-RPC 2.0 protocol version \`2024-11-05\` with zero write mutations. Both newline-delimited JSON and \`Content-Length\` framing are supported.

## Exposed Tools

- \`memory_search\`: BM25 + recency + tag-boost search with phrase hints.
- \`memory_get_chunk\`: full chunk text, citations, and scope-filtered backlinks.
- \`memory_timeline\`: chronological footprint feed.
- \`memory_list_sources\`: accessible sources only.
- \`memory_stats\`: aggregate counts strictly scoped to caller ceiling.

See also [[Privacy Scope Policy]] and [[memory-atlas Git History]].
`,
  },
  {
    filename: 'code/search-index-summary.js',
    title: 'search-index.js Summary',
    sourceType: 'code',
    scope: 'project',
    cluster: 'search',
    date: '2026-12-25T11:30:00.000Z',
    text: `// search-index.js Summary — Pure ESM BM25 Engine
// Cluster: search | Links: [[BM25 Hybrid Ranking Design]] [[Memory Atlas Manifesto]]
// Tags: #code #bm25 #tokenizer

export function tokenizeHybrid(text) {
  // Produces normalized ASCII tokens plus CJK character bigrams.
  // Excludes high-frequency stop words and splits hyphen/underscore identifiers.
  return text.toLowerCase().match(/[a-z0-9]{2,}|[\\u4e00-\\u9fff]{2}/g) || [];
}

export function computeBm25Score({ tf, docLen, avgDocLen, df, totalDocs }) {
  const k1 = 1.5;
  const b = 0.75;
  const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
  return idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * docLen) / avgDocLen)));
}
`,
  },
  {
    filename: 'repos/memory-atlas.gitlog',
    title: 'memory-atlas Git History',
    sourceType: 'git',
    scope: 'project',
    cluster: 'architecture',
    date: '2026-12-28T20:10:00.000Z',
    text: `commit 9f4c21a8e2b701d5c64498b32a7f0e91a1123c40
Author: Lin Zhou <lin.zhou@example.invalid>
Date: Mon Dec 28 20:10:00 2026 +0800

    feat(mcp): enforce default-deny scope escalation checks and audit trail

    Added authorizeScopeRequest guard before every tool execution and ensured
    backlinks never reveal titles above caller scope. Refs [[MCP Read-Only Server Spec]].

commit 7d2a19c0441f823e1b7a982120f5c4110b829d12
Author: Lin Zhou <lin.zhou@example.invalid>
Date: Sat Dec 26 17:45:00 2026 +0800

    feat(index): add quoted phrase boost and CJK bigram tokenization

    Improves recall for bilingual notes and exact architecture terms.
    See [[BM25 Hybrid Ranking Design]] and #bm25 #search.

commit 3b08e1f59902ab10c8d77412e45f9b117a4021c9
Author: Maya Sato <maya.sato@example.invalid>
Date: Tue Dec 22 12:18:00 2026 +0800

    init: content-addressed ingestor for markdown, gitlog, code, and jsonl transcripts

    Uses SHA-256 source IDs for idempotent local ingestion.
    Connected to [[Memory Atlas Manifesto]].
`,
  },
  {
    filename: 'notes/agent-security-checklist.md',
    sourceType: 'markdown',
    scope: 'project',
    cluster: 'privacy',
    date: '2026-12-23T18:05:00.000Z',
    text: `---
title: Agent Security Checklist
date: 2026-12-23
scope: project
tags: [security, mcp, checklist, redaction]
cluster: privacy
---

# Agent Security Checklist

Before connecting any local coding agent or meeting bot to Memory Atlas:

- Bind the agent to the narrowest scope token (\`project\` for repo coding, \`work\` for meeting summaries).
- Keep \`allowRestricted = false\` on external stdio connectors.
- Confirm secret scrubbing strips \`sk-*\`, \`ghp_*\`, \`AKIA*\`, JWTs, emails, and phone numbers.
- Audit denied calls weekly in \`audit.jsonl\` to spot over-eager prompt injections.

Links: [[Privacy Scope Policy]], [[Skill Deck Integration Note]].
`,
  },
  {
    filename: 'notes/skill-deck-integration.md',
    sourceType: 'markdown',
    scope: 'project',
    cluster: 'ecosystem',
    date: '2026-12-21T15:00:00.000Z',
    text: `---
title: Skill Deck Integration Note
date: 2026-12-21
scope: project
tags: [skill-deck, mcp, ecosystem, meet-agent]
cluster: ecosystem
---

# Skill Deck Integration Note

**Memory Atlas** pairs naturally with sibling local-first tools:
- \`skill-deck\` mounts \`memory-atlas\` as a read-only MCP memory server alongside other tool hubs.
- \`meet-agent\` exports structured JSONL meeting transcripts straight into the \`work\` scope.
- \`reel-craft\` queries \`public\` notes and Git logs to script launch walkthroughs cleanly.

See [[Meet-Agent Product Sync]] and [[Memory Atlas Manifesto]].
`,
  },
  {
    filename: 'meetings/2026-12-26-meet-agent-sync.jsonl',
    title: 'Meet-Agent Product Sync',
    sourceType: 'transcript',
    scope: 'work',
    cluster: 'ecosystem',
    date: '2026-12-26T15:00:00.000Z',
    text: `{"timestamp":"2026-12-26T15:00:00Z","speaker":"@alice","text":"Kickoff for Meet-Agent Product Sync. Primary goal is exporting minutes into [[Memory Atlas Manifesto]] under work scope."}
{"timestamp":"2026-12-26T15:04:12Z","speaker":"@bob","text":"Confirmed JSONL schema uses timestamp, speaker, and text fields. Partner review contact is alice.chen@example.invalid and bridge phone is +1-555-010-2048."}
{"timestamp":"2026-12-26T15:09:40Z","speaker":"@maya","text":"Action item: ensure [[Privacy Scope Policy]] strips emails and phones whenever a project-scoped agent reads derived summaries."}
{"timestamp":"2026-12-26T15:14:05Z","speaker":"@alice","text":"Next release target is Q1 2027. Link recap with [[Skill Deck Integration Note]] and tag #meet-agent #roadmap."}
`,
  },
  {
    filename: 'meetings/2026-12-19-q1-planning-minutes.md',
    sourceType: 'transcript',
    scope: 'work',
    cluster: 'planning',
    date: '2026-12-19T11:00:00.000Z',
    text: `---
title: Q1 Engineering Planning Minutes
date: 2026-12-19
scope: work
tags: [planning, roadmap, work, reliability]
cluster: planning
---

# Q1 Engineering Planning Minutes

Attendees: @alice, @lin, @david (contact: david.park@example.invalid, +1-555-014-8820).

## Priorities

- Ship local-first snapshot indexing with zero cloud fallback.
- Add interactive SVG backlink explorer to replace sprawling folder trees.
- Validate MCP compatibility with Claude Desktop, Codex CLI, and \`skill-deck\`.

Related: [[Meet-Agent Product Sync]] and [[Agent Security Checklist]].
`,
  },
  {
    filename: 'personal/2026-12-22-year-end-reflection.md',
    sourceType: 'markdown',
    scope: 'personal',
    cluster: 'journal',
    date: '2026-12-22T22:30:00.000Z',
    text: `---
title: Year-End Reflection & Reading Notes
date: 2026-12-22
scope: personal
tags: [journal, personal, reading, focus]
cluster: journal
---

# Year-End Reflection & Reading Notes

Finished re-reading *How to Take Smart Notes* and *A Philosophy of Software Design*. Deep modules make personal software feel calm decades later.

## 2027 Personal Habits

- Weekly Sunday digest exported to local Markdown (never public).
- Keep personal journals strictly inside \`personal\` scope so coding assistants never ingest them.
- Track calm mornings, running log, and book highlights with [[Memory Atlas Manifesto]].
- Emergency family contact placeholder: mom.home@example.invalid / +1-555-019-3301.
`,
  },
  {
    filename: 'personal/2026-12-14-learning-roadmap.md',
    sourceType: 'markdown',
    scope: 'personal',
    cluster: 'journal',
    date: '2026-12-14T20:00:00.000Z',
    text: `---
title: Personal Learning Roadmap 2027
date: 2026-12-14
scope: personal
tags: [personal, learning, systems, search]
cluster: journal
---

# Personal Learning Roadmap 2027

Topics to study deeply this winter:
1. Full-text search compression (roaring bitmaps, delta varints).
2. Capability-based security for local AI agents (see [[Privacy Scope Policy]]).
3. Local-first CRDT syncing for encrypted Markdown vaults.

Notes from reading [[BM25 Hybrid Ranking Design]] sparked ideas for bilingual bigram boosting.
`,
  },
  {
    filename: 'restricted/infra-key-rotation-runbook.md',
    sourceType: 'markdown',
    scope: 'restricted',
    cluster: 'vault',
    date: '2026-12-28T23:05:00.000Z',
    text: `---
title: Infra Key Rotation Runbook (Demo Vault)
date: 2026-12-28
scope: restricted
tags: [restricted, vault, rotation, incident]
cluster: vault
---

# Infra Key Rotation Runbook (Demo Vault)

Synthetic fixture values for testing the Memory Atlas secret scrubber and default-deny vault boundary:

- Staging LLM Gateway Key: \`sk-demo-0000FAKE1234567890abcdef\`
- CI Release Token: \`ghp_DEMO00000000000000000000000000000000\`
- Backup Archive Key ID: \`AKIAIOSFODNN7EXAMPLE\`
- On-call Security Lead: secops-demo@example.invalid / +1-555-017-9900
- webhook_secret="demo_webhook_super_secret_value_99"

## Rotation Checklist

1. Generate replacement key in offline HSM.
2. Verify external MCP agents return \`[REDACTED:API_KEY]\` and \`SCOPE_DENIED\`.
3. Cross-check [[Agent Security Checklist]] before closing incident ticket.
`,
  },
  {
    filename: 'restricted/agent-debug-session.jsonl',
    title: 'Agent Debug Session (Vault)',
    sourceType: 'transcript',
    scope: 'restricted',
    cluster: 'vault',
    date: '2026-12-27T01:12:00.000Z',
    text: `{"timestamp":"2026-12-27T01:12:00Z","speaker":"agent","text":"Attempted to inspect staging env using Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vLXVzZXIifQ.c2lnbmF0dXJlLWRlbW8"}
{"timestamp":"2026-12-27T01:12:18Z","speaker":"guard","text":"Blocked raw secret exfiltration and promoted session transcript to restricted scope per [[Privacy Scope Policy]]."}
{"timestamp":"2026-12-27T01:13:02Z","speaker":"operator","text":"Verified audit trail recorded denial. Contact audit-ops@example.invalid if replay required. #incident #restricted"}
`,
  },
]);

export function loadDemoLake(lake, { reset = false } = {}) {
  if (reset) {
    lake.reset();
  }
  let added = 0;
  let deduplicated = 0;
  for (const doc of DEMO_DOCUMENTS) {
    const res = lake.ingestDocument(doc);
    if (res.deduplicated) deduplicated += 1;
    else added += 1;
  }
  if (lake.lakeFile) {
    lake.save();
  }
  // Seed a couple of realistic audit trail entries only if empty
  if (lake.audit.entries.length === 0) {
    lake.audit.record({
      channel: 'mcp',
      client: 'Project Coding Agent',
      tool: 'memory_search',
      callerScope: 'project',
      requestedScope: 'project',
      target: 'BM25 ranking',
      decision: 'allow',
      resultCount: 4,
      redactionsApplied: 0,
      durationMs: 1.4,
    });
    lake.audit.record({
      channel: 'mcp',
      client: 'Project Coding Agent',
      tool: 'memory_search',
      callerScope: 'project',
      requestedScope: 'personal',
      target: 'year-end reflection',
      decision: 'deny',
      reason: 'Access denied: caller scope "project" cannot escalate to "personal".',
      resultCount: 0,
      redactionsApplied: 0,
      durationMs: 0.4,
    });
    lake.audit.record({
      channel: 'mcp',
      client: 'Work Sync Assistant',
      tool: 'memory_timeline',
      callerScope: 'work',
      requestedScope: 'work',
      target: '2026-12-19..*',
      decision: 'allow',
      resultCount: 10,
      redactionsApplied: 4,
      durationMs: 2.1,
    });
  }
  return { added, deduplicated, sources: lake.sources.size, chunks: lake.chunks.size };
}
