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
import { ingestDeltaPath } from './core/delta_indexer.js';
import { loadDemoLake } from './core/demo_data.js';
import { MemoryMcpServer } from './core/mcp_server.js';
import { exportKnowledgeGraphSvg } from './core/graph_export.js';
import { exportMemoryReportHtml } from './core/report_export.js';
import { exportEmbeddingChunksJsonl, exportObsidianVault } from './core/vault_export.js';
import { analyzeMemoryHealth } from './core/detector.js';
import { applyPolicyToText, compilePrivacyPolicy, describePrivacyPolicy, pruneLake } from './core/policy_pruner.js';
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
  node src/cli.js ingest <path> [--data-dir ./data] [--scope project] [--type auto|markdown|git|code|transcript] [--git-log] [--tags a,b] [--delta] [--verify-hash] [--no-prune-deleted]
  node src/cli.js search <query> [--data-dir ./data] [--scope project] [--mode hybrid|bm25|recency] [--type ...] [--tag ...] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--limit 10] [--json]
  node src/cli.js graph  [--data-dir ./data] [--scope project] [--theme light|dark] [--out knowledge-graph.svg] [--no-tags]
  node src/cli.js report [--data-dir ./data] [--scope project] [--theme light|dark] [--out artifacts/memory-report.html]
  node src/cli.js export-vault [--data-dir ./data] [--scope project] --out ./vault-export [--dry-run] [--no-index]
  node src/cli.js export-chunks [--data-dir ./data] [--scope project] [--type ...] [--tag ...] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--out artifacts/chunks.jsonl]
  node src/cli.js analyze [--data-dir ./data] [--scope project] [--dup-threshold 0.72] [--overlap 0.22] [--json]
  node src/cli.js prune  [--data-dir ./data] [--scope restricted] [--policy policy.json] [--min-decay 0.05] [--apply] [--json]
  node src/cli.js policy [--policy policy.json] [--redact "text"] [--json]
  node src/cli.js resources [--data-dir ./data] [--scope project] [--read memory://stats]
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
    if (flags.delta) {
      const deltaStats = ingestDeltaPath(lake, target, {
        scope: flags.scope ? String(flags.scope) : null,
        sourceType: flags.type ? String(flags.type) : 'auto',
        gitLog: Boolean(flags['git-log']),
        gitLimit: flags['git-limit'] ? Number(flags['git-limit']) : 30,
        tags,
        verifyHash: Boolean(flags['verify-hash']),
        pruneDeleted: !flags['no-prune-deleted'],
      });
      console.log(JSON.stringify({ ok: true, dataDir, ...deltaStats }, null, 2));
      return;
    }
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

  if (command === 'report') {
    ensureDemoIfEmpty(lake);
    const callerScope = normalizeScope(String(flags.scope || 'project'));
    if (!callerScope) {
      console.error(`Error: invalid scope "${flags.scope}".`);
      process.exit(1);
    }
    const html = exportMemoryReportHtml(lake, {
      callerScope,
      allowRestricted: callerScope === 'restricted' || Boolean(flags['allow-restricted']),
      theme: flags.theme === 'dark' ? 'dark' : 'light',
    });
    if (flags.out) {
      const dest = path.resolve(String(flags.out));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, html, 'utf8');
      console.log(`Exported offline interactive HTML report: ${dest} (${Buffer.byteLength(html)} bytes)`);
    } else {
      process.stdout.write(html);
    }
    return;
  }

  if (command === 'export-vault') {
    ensureDemoIfEmpty(lake);
    const callerScope = normalizeScope(String(flags.scope || 'project'));
    if (!callerScope) {
      console.error(`Error: invalid scope "${flags.scope}".`);
      process.exit(1);
    }
    const rawPolicy = flags.policy ? JSON.parse(fs.readFileSync(path.resolve(String(flags.policy)), 'utf8')) : {};
    const dryRun = Boolean(flags['dry-run']);
    if (!flags.out && !dryRun) {
      console.error('Error: export-vault requires --out <dir> (or pass --dry-run).');
      process.exit(1);
    }
    const res = exportObsidianVault(lake, {
      callerScope,
      allowRestricted: callerScope === 'restricted' || Boolean(flags['allow-restricted']),
      policy: rawPolicy,
      outDir: flags.out ? String(flags.out) : null,
      dryRun,
      includeIndex: !flags['no-index'],
      includeContent: false,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'export-chunks') {
    ensureDemoIfEmpty(lake);
    const callerScope = normalizeScope(String(flags.scope || 'project'));
    if (!callerScope) {
      console.error(`Error: invalid scope "${flags.scope}".`);
      process.exit(1);
    }
    const rawPolicy = flags.policy ? JSON.parse(fs.readFileSync(path.resolve(String(flags.policy)), 'utf8')) : {};
    const res = exportEmbeddingChunksJsonl(lake, {
      callerScope,
      allowRestricted: callerScope === 'restricted' || Boolean(flags['allow-restricted']),
      policy: rawPolicy,
      sourceType: flags.type ? String(flags.type) : null,
      tag: flags.tag ? String(flags.tag) : null,
      since: flags.since ? String(flags.since) : null,
      until: flags.until ? String(flags.until) : null,
      minChars: flags['min-chars'] ? Number(flags['min-chars']) : 0,
      outPath: flags.out ? String(flags.out) : null,
    });
    if (flags.out) {
      console.log(JSON.stringify({
        ok: true,
        callerScope: res.callerScope,
        count: res.count,
        hiddenChunks: res.hiddenChunks,
        totalTokens: res.totalTokens,
        totalRedactions: res.totalRedactions,
        bytes: res.bytes,
        outPath: res.outPath,
      }, null, 2));
    } else {
      process.stdout.write(res.jsonl);
    }
    return;
  }

  if (command === 'analyze') {
    ensureDemoIfEmpty(lake);
    const callerScope = normalizeScope(String(flags.scope || 'project'));
    if (!callerScope) {
      console.error(`Error: invalid scope "${flags.scope}".`);
      process.exit(1);
    }
    const res = analyzeMemoryHealth(lake, {
      callerScope,
      allowRestricted: callerScope === 'restricted' || Boolean(flags['allow-restricted']),
      duplicateThreshold: flags['dup-threshold'] !== undefined ? Number(flags['dup-threshold']) : 0.72,
      contradictionOverlap: flags.overlap !== undefined ? Number(flags.overlap) : 0.22,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Scope: ${callerScope} | Sources: ${res.summary.visibleSources} | Chunks: ${res.summary.visibleChunks} | Clusters: ${res.summary.clusters} | Duplicates: ${res.summary.duplicateGroups} groups (${res.summary.duplicatePairs} pairs) | Contradictions: ${res.summary.contradictions}`);
    return;
  }

  if (command === 'policy') {
    const rawPolicy = flags.policy ? JSON.parse(fs.readFileSync(path.resolve(String(flags.policy)), 'utf8')) : {};
    const compiled = compilePrivacyPolicy(rawPolicy);
    if (typeof flags.redact === 'string') {
      const out = applyPolicyToText(flags.redact, compiled);
      console.log(JSON.stringify({ ...out, warnings: compiled.warnings }, null, 2));
      return;
    }
    console.log(JSON.stringify(describePrivacyPolicy(compiled), null, 2));
    return;
  }

  if (command === 'prune') {
    ensureDemoIfEmpty(lake);
    const rawPolicy = flags.policy ? JSON.parse(fs.readFileSync(path.resolve(String(flags.policy)), 'utf8')) : {};
    const compiled = compilePrivacyPolicy(rawPolicy);
    const callerScope = flags.scope ? normalizeScope(String(flags.scope)) : null;
    if (flags.scope && !callerScope) {
      console.error(`Error: invalid scope "${flags.scope}".`);
      process.exit(1);
    }
    const res = pruneLake(lake, {
      callerScope,
      allowRestricted: !callerScope || callerScope === 'restricted' || Boolean(flags['allow-restricted']),
      policy: compiled,
      minDecayScore: flags['min-decay'] !== undefined ? Number(flags['min-decay']) : undefined,
      dryRun: !flags.apply,
      force: Boolean(flags.force),
      now: flags.now ? String(flags.now) : Date.now(),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'resources') {
    ensureDemoIfEmpty(lake);
    const maxScope = String(flags.scope || 'project');
    const allowRestricted = maxScope === 'restricted' || Boolean(flags['allow-restricted']);
    const mcp = new MemoryMcpServer({
      lake,
      maxScope,
      allowRestricted,
      clientName: 'cli-resources',
      channel: 'cli',
    });
    if (typeof flags.read === 'string') {
      const { response } = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: flags.read } });
      if (response.error) {
        console.error(JSON.stringify(response.error, null, 2));
        process.exit(1);
      }
      console.log(response.result.contents[0]?.text ?? '');
      return;
    }
    const { response } = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' });
    console.log(JSON.stringify(response.result, null, 2));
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
