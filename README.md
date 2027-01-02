# Memory Atlas

[![CI](https://github.com/meat-daemon-404/memory-atlas/actions/workflows/ci.yml/badge.svg)](https://github.com/meat-daemon-404/memory-atlas/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/GitHub%20Pages-Live%20Report-5645d4)](https://meat-daemon-404.github.io/memory-atlas/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-1aae39)](#quick-start)

**100% local-first personal digital footprint lake & privacy-scoped read-only MCP memory.**

> **Live Interactive Report (zero-CDN):** [https://meat-daemon-404.github.io/memory-atlas/](https://meat-daemon-404.github.io/memory-atlas/) · [Knowledge Graph SVG](https://meat-daemon-404.github.io/memory-atlas/knowledge-graph.svg) · [Chunks JSONL](https://meat-daemon-404.github.io/memory-atlas/chunks.jsonl) · [Vault MOC](https://meat-daemon-404.github.io/memory-atlas/vault-index.md) · [Manifest JSON](https://meat-daemon-404.github.io/memory-atlas/manifest.json)

Pure Node.js 20/24 ESM + vanilla HTML/CSS/JS. **Zero external npm dependencies. Zero external CDNs. Zero cloud sync.**

![Memory Atlas Explorer](docs/screenshot-explorer.png)

## Why Memory Atlas?

Coding agents and meeting assistants constantly ask for personal context — notes, Git history, architecture specs, and meeting minutes — yet handing them raw filesystem access leaks private journals, credentials, and emails.

Memory Atlas puts a **calm, content-addressed local lake** and a **default-deny privacy-scoped MCP boundary** in front of your personal digital footprint:

- **Multi-Source Local Ingestor (`src/core/ingestor.js`)** — indexes Markdown notes (with frontmatter, `#tags`, `[[wikilinks]]`, and entities), Git commit logs, code/text summaries, and JSONL/Markdown meeting & agent transcripts using deterministic SHA-256 content addressing.
- **Zero-Dependency BM25 Search Engine (`src/core/index.js`)** — Okapi BM25 (`k1=1.5, b=0.75`) with CJK bigram tokenization, `"quoted phrase"` boosts, `#tag` filters, recency decay, and time-range queries — computing IDF strictly over the caller's authorized slice so restricted term frequencies never leak.
- **Privacy-Scoped Access Control & Secret Scrubber (`src/core/privacy.js`)** — monotonic 5-tier scopes (`public < project < work < personal < restricted`) with default-deny policy, escalation rejection (`SCOPE_DENIED`), automatic secret promotion, and regex redaction of API keys, GitHub/AWS/Slack tokens, JWTs, Bearer tokens, secret assignments, emails, and phones (without mangling ISO dates or commit hashes).
- **Read-Only Stdio JSON-RPC 2.0 MCP Server (`src/core/mcp_server.js`)** — exposes 5 strictly read-only tools (`memory_search`, `memory_get_chunk`, `memory_timeline`, `memory_list_sources`, `memory_stats`), supports both newline-delimited JSON and `Content-Length` framing, always enforces secret scrubbing, and records every query into `audit.jsonl`.
- **Notion-Styled Atlas Explorer UI (`public/`)** — warm editorial Light default + harmonious Dark toggle, instant scope switcher (`public` / `project` / `work` / `personal` / `restricted`), BM25 result cards, document reader with citation copy & backlinks, timeline feed, interactive SVG knowledge graph, live MCP query simulator, audit trail table, and local note ingestion.

## Architecture

```mermaid
flowchart LR
  MD["Markdown Notes"] --> ING["Content-Addressed Ingestor (SHA-256)"]
  GIT["Git Commit Logs"] --> ING
  CODE["Code / Text"] --> ING
  TR["Meeting / Agent JSONL"] --> ING
  ING --> LAKE["Local Memory Lake (lake.json)"]
  LAKE --> BM25["BM25 + Recency + Tag Boost"]
  BM25 --> PRIV["Default-Deny Scope Gate & Secret Scrubber"]
  PRIV --> MCP["Read-Only Stdio MCP Server (JSON-RPC 2.0)"]
  PRIV --> UI["Notion-Styled Atlas Explorer (127.0.0.1:4318)"]
  MCP --> AUD["Local Audit Trail (audit.jsonl)"]
  UI --> AUD
```

## Quick Start

```bash
# Requires Node.js >= 20 (zero npm install needed!)
node src/cli.js demo --reset
node src/cli.js serve
# Open http://127.0.0.1:4318
```

Run the test suite:

```bash
node --test test/*.test.js
```

## What's New in v3.2

- **Markdown / Obsidian Vault Exporter (`src/core/vault_export.js`)**: Exports privacy-scoped `.md` notes grouped by cluster with YAML frontmatter, scoped Obsidian `[[wikilinks|Title]]` (never revealing higher-scope titles), mandatory secret/PII scrubbing, atomic temp-rename writes, traversal-safe path enforcement, and a root `_Index.md` Map of Content (`export-vault --scope project --out ./vault-export [--dry-run] [--no-index]` and `GET /api/export/vault`).
- **Embedding-Ready JSONL Chunk Exporter (`src/core/vault_export.js`)**: Emits deterministic scrubbed JSONL chunk records with `embeddingText`, `tokenEstimate` (Latin + CJK heuristic), `outlinkSourceIds` (strictly scoped), `citation`, and `redactionsApplied` filters (`--type`, `--tag`, `--since`, `--until`, `--min-chars`), wired via `export-chunks --scope work --out artifacts/chunks.jsonl` and `GET /api/export/chunks.jsonl`.

## What's New in v3.1

- **Incremental SHA-256 Delta Indexer (`src/core/delta_indexer.js`)**: Persistent `delta-manifest.json` tracks `(origin, size, mtimeMs, contentHash, sourceId, chunkIds)` so unchanged files skip disk reads entirely (or skip re-chunking when touched with identical SHA-256), modified files replace stale chunks cleanly, deleted files are garbage-collected (`--no-prune-deleted` to opt out), and shared content-addressed duplicates are never prematurely dropped. Exposed via `node src/cli.js ingest <path> --delta [--verify-hash] [--no-prune-deleted]` and embedded as `lastDelta` telemetry inside `artifacts/memory-report.html`.
- **Index Throughput Benchmark (`scripts/bench-index.mjs`, `npm run bench:index`)**: Measures cold full ingest vs warm stat delta vs hash-verified delta vs 5% modified/added/deleted delta vs hybrid search latency (`200` docs / `399` chunks on Node 24: cold `59.36 ms` / `3,369 files/s`, warm stat delta `8.28 ms` / **`24,155 files/s`** / **`7.17× faster`**, 5% delta `10.88 ms`, hybrid search `7.35 ms/query`).

## What's New in v3.0

- **Privacy-Policy Redactor & TTL/Decay Pruner (`src/core/policy_pruner.js`)**: Declarative per-scope TTLs, exponential retention decay scores, evergreen/pinned tag immunity, tag-based scope promotion, blocked tags & deny terms, and custom redaction rules (malformed regex safely degrades to literal match). `prune` defaults to **dry-run**; `--apply` removes expired/decayed chunks, cleans orphaned sources, recomputes backlinks, and records an audit entry.
- **Contradiction / Duplicate Memory Detector & Clusterer (`src/core/detector.js`)**: Strictly privacy-scoped analysis detecting **exact & near-duplicate** chunks (Union-Find canonical grouping), **contradictions** (numeric/setting mismatches, quarter/timeline conflicts, and EN/CJK policy polarity flips), and deterministic TF-IDF + tag-affinity **memory clusters** with cohesion and centroid tracking.
- **MCP Resource Export & Zero-CDN Interactive HTML Report (`src/core/mcp_server.js`, `src/core/report_export.js`)**: Adds MCP `resources/list`, `resources/templates/list`, and `resources/read` (`memory://manifest`, `memory://stats`, `memory://timeline`, `memory://health`, `memory://policy`, `memory://graph.svg`, `memory://report.html`, `memory://source/{id}`, `memory://chunk/{id}`) plus read-only `memory_health` and `memory_prune_plan` tools. The exported `.html` report enforces strict CSP (`default-src 'none'`), zero external CDNs, XSS-safe JSON escaping, mandatory secret redaction, and Light/Dark tabs for Overview, Timeline, Knowledge Graph, and Conflicts/Duplicates.

## What's New in v2.0

- **Hybrid Retrieval Ranker (`src/core/index.js`)**: Fuses normalized **Okapi BM25 + L2-normalized TF-IDF Cosine Similarity + exponential recency decay + title/tag/phrase boosts**, selectable via `--mode hybrid|bm25|recency` (CLI, HTTP `?mode=`, and MCP `memory_search`), returning explainable `scoreBreakdown` metrics while keeping all corpus statistics strictly scoped to authorized slices.
- **Offline Zero-CDN SVG Knowledge Graph Exporter (`src/core/graph_export.js`)**: Deterministic Notion-styled concept association graph rendering explicit `[[wikilinks]]` (solid) and shared `#tag` affinities (dashed) in Light/Dark themes with strict privacy-scope filtering (`node src/cli.js graph --scope work --out artifacts/knowledge-graph.svg` and `GET /api/graph.svg`).
- **Retrieval Benchmark (`scripts/bench_retrieval.mjs`)**: Run `npm run bench` to measure `P@3`, `R@5`, `MRR`, and latency across `hybrid`, `bm25`, and `recency`.

## CLI Usage

```bash
# Seed or reset the built-in synthetic demo lake (zero real secrets)
node src/cli.js demo [--data-dir ./data] [--reset]

# Ingest local files, folders, or a Git repository's commit log
node src/cli.js ingest ./notes --scope project
node src/cli.js ingest ./notes --scope project --delta [--verify-hash] [--no-prune-deleted]
node src/cli.js ingest ./my-repo --git-log --git-limit 40 --scope project --tags repo

# Search locally with privacy scope enforcement and selectable ranker mode
node src/cli.js search '"privacy scope"' --scope project --mode hybrid
node src/cli.js search "BM25" --scope work --mode bm25 --type markdown --tag bm25 --json

# Export an offline zero-CDN SVG concept graph scoped to caller tier
node src/cli.js graph --scope work --theme light --out artifacts/knowledge-graph.svg

# Export a zero-CDN interactive HTML memory report (timeline + graph + conflicts)
node src/cli.js report --scope project --theme light --out artifacts/memory-report.html

# Export a privacy-scoped Obsidian/Markdown vault (frontmatter + [[wikilinks]] + _Index.md)
node src/cli.js export-vault --scope project --out ./vault-export [--dry-run] [--no-index]

# Export embedding-ready scrubbed JSONL chunks
node src/cli.js export-chunks --scope work --out artifacts/chunks.jsonl

# Detect contradictions, duplicates, and topic clusters
node src/cli.js analyze --scope project --json

# Preview (dry-run default) or apply TTL/decay pruning
node src/cli.js prune --scope restricted --min-decay 0.05 --json
node src/cli.js prune --scope restricted --min-decay 0.05 --apply

# Inspect privacy policy or test custom redaction rules
node src/cli.js policy --redact "Token sk-demo-0000FAKE1234567890abcdef"

# List or read privacy-scoped MCP resources
node src/cli.js resources --scope project
node src/cli.js resources --scope project --read memory://health

# Run precision/recall/MRR retrieval benchmark
npm run bench

# Run incremental SHA-256 delta indexing benchmark
npm run bench:index

# Run the read-only stdio JSON-RPC 2.0 MCP server
node src/cli.js mcp --scope project --client codex-cli

# Launch the local Atlas Explorer UI
node src/cli.js serve --port 4318 --host 127.0.0.1
```

## MCP Client Configuration

Point any MCP-compatible coding agent to Memory Atlas with the narrowest scope token it needs:

```json
{
  "mcpServers": {
    "memory-atlas": {
      "command": "node",
      "args": [
        "/path/to/memory-atlas/src/cli.js",
        "mcp",
        "--data-dir",
        "/path/to/memory-atlas/data",
        "--scope",
        "project",
        "--client",
        "coding-agent"
      ]
    }
  }
}
```

### Exposed Read-Only Tools

| Tool | Purpose |
| :--- | :--- |
| `memory_search` | BM25 + recency + tag-boost search with phrase hints and scrubbed snippets |
| `memory_get_chunk` | Retrieve a single scrubbed chunk with citation string and scoped backlinks |
| `memory_timeline` | Chronological footprint feed filtered by scope, type, and date range |
| `memory_list_sources` | List accessible footprint sources only |
| `memory_stats` | Scoped statistics without leaking higher-tier record counts |
| `memory_health` | Scoped duplicate groups, contradictions, and topic clusters |
| `memory_prune_plan` | Read-only dry-run TTL/decay pruning plan within caller scope |

### Exported MCP Resources (`resources/list`, `resources/read`)

`memory://manifest`, `memory://stats`, `memory://timeline`, `memory://health`, `memory://policy`, `memory://graph.svg`, `memory://report.html`, plus URI templates `memory://source/{sourceId}` and `memory://chunk/{chunkId}` (default-deny scoped and always scrubbed).

## Screenshots

| Knowledge Graph | MCP Query Simulator (Default-Deny) | Dark Mode |
| :---: | :---: | :---: |
| ![Knowledge Graph](docs/screenshot-graph.png) | ![MCP Simulator](docs/screenshot-mcp.png) | ![Dark Mode](docs/screenshot-dark.png) |

## Privacy & Security Guarantees

1. **Default-Deny**: missing, empty, or invalid scopes fail closed. A caller bound to `project` cannot read `work`, `personal`, or `restricted` records across search, direct chunk fetches, timeline, sources, backlinks, or stats.
2. **Escalation Rejection**: requesting `scope: "personal"` from a `project` MCP client returns `SCOPE_DENIED` (`isError: true`) and logs the attempt in `audit.jsonl`.
3. **Mandatory MCP Redaction**: secret scrubbing cannot be disabled by external MCP callers. All built-in demo credentials use synthetic RFC 2606 / `DEMO` / `555-01xx` placeholders.
4. **No External Network Calls**: the local explorer binds to `127.0.0.1` by default, loads zero external CDNs, and operates fully offline.

## Design System

Styled after Notion's warm editorial workspace aesthetic documented in [`DESIGN.md`](./DESIGN.md).

## License

[MIT](./LICENSE)
