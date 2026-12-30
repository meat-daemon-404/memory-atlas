#!/usr/bin/env node
/**
 * Memory Atlas CLI
 * Commands:
 *   demo   [--data-dir ./data] [--reset]
 *   ingest <path> [--data-dir ./data] [--scope project] [--type auto] [--git-log]
 *   search <query> [--data-dir ./data] [--scope project] [--type ...] [--tag ...] [--json]
 *   mcp    [--data-dir ./data] [--scope project] [--client cli-agent] [--allow-restricted]
 *   serve  [--data-dir ./data] [--port 4318] [--host 127.0.0.1]
 */

import path from 'node:path';
import { MemoryLake } from './core/index.js';
import { ingestPath } from './core/ingestor.js';
import { loadDemoLake } from './core/demo_data.js';
import { MemoryMcpServer } from './core/mcp_server.js';
import { exportKnowledgeGraphSvg } from './core/graph_export.js';
import { createAtlasServer } from './server.js';
import { normalizeScope } from './core/privacy.js';
import fs from 'node:fs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq >= 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || 'help', args: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`Memory Atlas — Local-First Digital Footprint Lake & Privacy-Scoped MCP Memory

Usage:
  node src/cli.js demo   [--data-dir ./data] [--reset]
  node src/cli.js ingest <path> [--data-dir ./data] [--scope project] [--type auto|markdown|git|code|transcript] [--git-log] [--tags a,b]
  node src/cli.js search <query> [--data-dir ./data] [--scope project] [--mode hybrid|bm25|recency] [--type ...] [--tag ...] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--limit 10] [--json]
  node src/cli.js graph  [--data-dir ./data] [--scope project] [--theme light|dark] [--out knowledge-graph.svg] [--no-tags]
  node src/cli.js mcp    [--data-dir ./data] [--scope project] [--client cli-agent] [--allow-restricted]
  node src/cli.js serve  [--data-dir ./data] [--port 4318] [--host 127.0.0.1]
`);
}

function ensureDemoIfEmpty(lake) {
  if (lake.sources.size === 0) {
    loadDemoLake(lake);
  }
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const dataDir = path.resolve(String(flags['data-dir'] || './data'));
  const lake = new MemoryLake({ dataDir });

  if (command === 'demo') {
    const res = loadDemoLake(lake, { reset: Boolean(flags.reset) });
    console.log(JSON.stringify({ ok: true, dataDir, ...res }, null, 2));
    return;
  }

  if (command === 'ingest') {
    const target = args[0];
    if (!target) {
      console.error('Error: ingest requires a <path> argument.');
      process.exit(1);
    }
    const tags = typeof flags.tags === 'string'
      ? flags.tags.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const { sources, chunks } = ingestPath(target, {
      scope: flags.scope ? String(flags.scope) : null,
      sourceType: flags.type ? String(flags.type) : 'auto',
      gitLog: Boolean(flags['git-log']),
      gitLimit: flags['git-limit'] ? Number(flags['git-limit']) : 30,
      tags,
    });
    const bySource = new Map();
    for (const chunk of chunks) {
      if (!bySource.has(chunk.sourceId)) bySource.set(chunk.sourceId, []);
      bySource.get(chunk.sourceId).push(chunk);
    }
    let added = 0;
    let deduplicated = 0;
    for (const src of sources) {
      const out = lake.addIngested(src, bySource.get(src.id) || []);
      if (out.deduplicated) deduplicated += 1;
      else added += 1;
    }
    lake.save();
    console.log(JSON.stringify({
      ok: true,
      dataDir,
      added,
      deduplicated,
      totalSources: lake.sources.size,
      totalChunks: lake.chunks.size,
    }, null, 2));
    return;
  }

  if (command === 'search') {
    ensureDemoIfEmpty(lake);
    const query = args.join(' ');
    const callerScope = normalizeScope(String(flags.scope || 'project'));
    if (!callerScope) {
      console.error(`Error: invalid scope "${flags.scope}".`);
      process.exit(1);
    }
    const res = lake.search(query, {
      callerScope,
      allowRestricted: callerScope === 'restricted' || Boolean(flags['allow-restricted']),
      mode: flags.mode ? String(flags.mode) : 'hybrid',
      scrub: flags['no-scrub'] ? false : true,
      sourceType: flags.type ? String(flags.type) : null,
      tag: flags.tag ? String(flags.tag) : null,
      since: flags.since ? String(flags.since) : null,
      until: flags.until ? String(flags.until) : null,
      limit: Math.max(1, Number(flags.limit) || 10),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Mode: ${res.mode} | Scope: ${callerScope} | Matches: ${res.results.length} | Hidden above scope: ${res.hiddenCount} | Redactions: ${res.redactionsApplied}`);
    for (const item of res.results) {
      const b = item.scoreBreakdown || item.breakdown || {};
      console.log(`\n[${item.score.toFixed(2)}] ${item.chunk.title} · ${item.chunk.heading}`);
      console.log(`  ${item.chunk.sourceType} | scope:${item.chunk.scope} | ${item.chunk.date.slice(0, 10)} | id:${item.chunk.id} | bm25=${b.bm25 ?? 0} cos=${b.tfidfCosine ?? 0} rec=${b.recency ?? 0}`);
      console.log(`  ${item.snippet}`);
    }
    return;
  }

  if (command === 'graph') {
    ensureDemoIfEmpty(lake);
    const callerScope = normalizeScope(String(flags.scope || 'project'));
    if (!callerScope) {
      console.error(`Error: invalid scope "${flags.scope}".`);
      process.exit(1);
    }
    const svg = exportKnowledgeGraphSvg(lake, {
      callerScope,
      allowRestricted: callerScope === 'restricted' || Boolean(flags['allow-restricted']),
      theme: flags.theme === 'dark' ? 'dark' : 'light',
      includeTagEdges: !flags['no-tags'],
    });
    if (flags.out) {
      const dest = path.resolve(String(flags.out));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, svg, 'utf8');
      console.log(`Exported offline SVG knowledge graph: ${dest} (${Buffer.byteLength(svg)} bytes)`);
    } else {
      process.stdout.write(svg);
    }
    return;
  }

  if (command === 'mcp') {
    ensureDemoIfEmpty(lake);
    const maxScope = String(flags.scope || 'project');
    const allowRestricted = Boolean(flags['allow-restricted']);
    const clientName = String(flags.client || 'stdio-mcp-client');
    const server = new MemoryMcpServer({
      lake,
      maxScope,
      allowRestricted,
      clientName,
      channel: 'mcp',
    });
    server.attachStreams(process.stdin, process.stdout);
    process.stderr.write(`memory-atlas MCP server listening on stdio (maxScope=${maxScope}, allowRestricted=${allowRestricted})\n`);
    return;
  }

  if (command === 'serve') {
    ensureDemoIfEmpty(lake);
    const port = Number(flags.port || process.env.PORT || 4318);
    const host = String(flags.host || '127.0.0.1');
    const server = createAtlasServer({ lake });
    server.listen(port, host, () => {
      console.log(`Memory Atlas Explorer running at http://${host}:${port} (${lake.sources.size} sources, ${lake.chunks.size} chunks)`);
    });
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
