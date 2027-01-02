/**
 * Local-first HTTP server for Memory Atlas Explorer UI & live MCP Simulator.
 * Zero external dependencies — pure Node.js node:http.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_TOKENS, normalizeScope, SCOPE_META, SCOPES } from './core/privacy.js';
import { MemoryMcpServer, MCP_TOOLS } from './core/mcp_server.js';
import { exportKnowledgeGraphSvg } from './core/graph_export.js';
import { exportMemoryReportHtml } from './core/report_export.js';
import { exportEmbeddingChunksJsonl, exportObsidianVault } from './core/vault_export.js';
import { analyzeMemoryHealth } from './core/detector.js';
import { applyPolicyToText, compilePrivacyPolicy, describePrivacyPolicy, planPrune, pruneLake } from './core/policy_pruner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
});

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const parts = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(parts).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, publicDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }
  const safePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolved = path.resolve(publicDir, safePath);
  if (!resolved.startsWith(publicDir + path.sep) && resolved !== path.join(publicDir, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(resolved).pipe(res);
}

export function createAtlasServer({ lake, publicDir = DEFAULT_PUBLIC_DIR } = {}) {
  if (!lake) throw new Error('createAtlasServer requires a MemoryLake instance.');

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const sp = parsedUrl.searchParams;

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          name: 'memory-atlas',
          version: '3.2.0',
          readOnlyMcp: true,
          sources: lake.sources.size,
          chunks: lake.chunks.size,
        });
        return;
      }

      if (pathname === '/api/meta' && req.method === 'GET') {
        sendJson(res, 200, {
          scopes: SCOPES,
          scopeMeta: SCOPE_META,
          tools: MCP_TOOLS,
          tokens: Object.entries(DEMO_TOKENS).map(([id, info]) => ({ id, ...info })),
        });
        return;
      }

      if (pathname === '/api/overview' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const stats = lake.stats({ callerScope, allowRestricted });
        const { sources, hiddenSources } = lake.listSources({ callerScope, allowRestricted });
        sendJson(res, 200, { stats, sources, hiddenSources });
        return;
      }

      if (pathname === '/api/search' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const scrub = sp.get('scrub') !== '0';
        const result = lake.search(sp.get('q') || '', {
          callerScope,
          allowRestricted,
          scrub,
          mode: sp.get('mode') || 'hybrid',
          sourceType: sp.get('type') || null,
          tag: sp.get('tag') || null,
          since: sp.get('since') || null,
          until: sp.get('until') || null,
          limit: Math.min(60, Math.max(1, Number(sp.get('limit')) || 24)),
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname.startsWith('/api/chunks/') && req.method === 'GET') {
        let chunkId;
        try {
          chunkId = decodeURIComponent(pathname.slice('/api/chunks/'.length));
        } catch {
          sendJson(res, 400, { error: 'Malformed chunk ID encoding.' });
          return;
        }
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const scrub = sp.get('scrub') !== '0';
        const result = lake.getChunk(chunkId, { callerScope, allowRestricted, scrub });
        if (result.denied) {
          sendJson(res, 403, { error: 'SCOPE_DENIED', message: result.reason });
          return;
        }
        if (!result.found) {
          sendJson(res, 404, { error: 'NOT_FOUND', chunkId });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/timeline' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const scrub = sp.get('scrub') !== '0';
        const result = lake.timeline({
          callerScope,
          allowRestricted,
          scrub,
          sourceType: sp.get('type') || null,
          since: sp.get('since') || null,
          until: sp.get('until') || null,
          limit: Math.min(100, Math.max(1, Number(sp.get('limit')) || 60)),
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/graph.svg' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const svg = exportKnowledgeGraphSvg(lake, {
          callerScope,
          allowRestricted,
          theme: sp.get('theme') === 'dark' ? 'dark' : 'light',
          includeTagEdges: sp.get('tags') !== '0',
        });
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(svg);
        return;
      }

      if (pathname === '/api/graph' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        sendJson(res, 200, lake.graph({ callerScope, allowRestricted }));
        return;
      }

      if (pathname === '/api/audit' && req.method === 'GET') {
        const limit = Math.min(200, Math.max(1, Number(sp.get('limit')) || 80));
        const decision = sp.get('decision') || null;
        sendJson(res, 200, { entries: lake.audit.list({ limit, decision }) });
        return;
      }

      if (pathname === '/api/policy' && req.method === 'GET') {
        sendJson(res, 200, describePrivacyPolicy(compilePrivacyPolicy()));
        return;
      }

      if (pathname === '/api/policy/redact' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const policy = compilePrivacyPolicy(body.policy || {});
        const result = applyPolicyToText(body.text || '', policy);
        sendJson(res, 200, { ...result, warnings: policy.warnings });
        return;
      }

      if (pathname === '/api/prune/plan' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const minDecayScore = sp.get('minDecay') !== null ? Number(sp.get('minDecay')) : undefined;
        const plan = planPrune(lake, {
          callerScope,
          allowRestricted,
          minDecayScore,
          now: sp.get('now') || Date.now(),
        });
        sendJson(res, 200, { ...plan, dryRun: true });
        return;
      }

      if (pathname === '/api/prune' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const callerScope = normalizeScope(body.scope || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted' && Boolean(body.allowRestricted);
        const policy = compilePrivacyPolicy(body.policy || {});
        const result = pruneLake(lake, {
          callerScope,
          allowRestricted,
          policy,
          minDecayScore: body.minDecayScore,
          dryRun: body.dryRun !== false,
          force: Boolean(body.force),
          channel: 'http',
          client: body.client || 'http-pruner',
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/analyze' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const dupThreshold = sp.get('dupThreshold') !== null ? Number(sp.get('dupThreshold')) : 0.72;
        const overlap = sp.get('overlap') !== null ? Number(sp.get('overlap')) : 0.22;
        sendJson(res, 200, analyzeMemoryHealth(lake, {
          callerScope,
          allowRestricted,
          duplicateThreshold: dupThreshold,
          contradictionOverlap: overlap,
        }));
        return;
      }

      if (pathname === '/api/report.html' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const html = exportMemoryReportHtml(lake, {
          callerScope,
          allowRestricted,
          theme: sp.get('theme') === 'dark' ? 'dark' : 'light',
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (pathname === '/api/export/chunks.jsonl' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const exp = exportEmbeddingChunksJsonl(lake, {
          callerScope,
          allowRestricted,
          sourceType: sp.get('type') || null,
          tag: sp.get('tag') || null,
          since: sp.get('since') || null,
          until: sp.get('until') || null,
        });
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(exp.jsonl);
        return;
      }

      if (pathname === '/api/export/vault' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const allowRestricted = callerScope === 'restricted';
        const exp = exportObsidianVault(lake, {
          callerScope,
          allowRestricted,
          dryRun: true,
          includeIndex: sp.get('index') !== '0',
          includeContent: sp.get('content') === '1',
        });
        sendJson(res, 200, exp);
        return;
      }

      if (pathname === '/api/mcp/resources' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const mcp = new MemoryMcpServer({
          lake,
          maxScope: callerScope,
          allowRestricted: callerScope === 'restricted',
          clientName: 'http-resource-list',
          channel: 'http',
        });
        const { response } = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' });
        sendJson(res, 200, response.result);
        return;
      }

      if (pathname === '/api/mcp/resource' && req.method === 'GET') {
        const callerScope = normalizeScope(sp.get('scope') || 'work');
        if (!callerScope) {
          sendJson(res, 403, { error: 'Invalid scope (default-deny).' });
          return;
        }
        const uri = sp.get('uri') || '';
        const mcp = new MemoryMcpServer({
          lake,
          maxScope: callerScope,
          allowRestricted: callerScope === 'restricted',
          clientName: 'http-resource-read',
          channel: 'http',
        });
        const { response } = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } });
        if (response.error) {
          const status = response.error.code === -32003 ? 403 : (response.error.code === -32002 ? 404 : 400);
          sendJson(res, status, { error: response.error.message, code: response.error.code });
          return;
        }
        sendJson(res, 200, response.result);
        return;
      }

      if (pathname === '/api/mcp' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const tokenId = body.token || null;
        const tokenEntry = tokenId && DEMO_TOKENS[tokenId] ? DEMO_TOKENS[tokenId] : null;
        const maxScope = tokenEntry ? tokenEntry.scope : normalizeScope(body.maxScope || 'project');
        const allowRestricted = tokenEntry ? tokenEntry.allowRestricted : Boolean(body.allowRestricted);
        const clientName = tokenEntry ? tokenEntry.name : (body.clientName || 'ui-mcp-simulator');
        const rpc = body.rpc || body.request;

        const mcp = new MemoryMcpServer({
          lake,
          maxScope,
          allowRestricted,
          clientName,
          channel: 'mcp-sim',
        });
        const { response, audit } = mcp.handleMessage(rpc);
        sendJson(res, 200, {
          caller: { token: tokenId, name: clientName, maxScope, allowRestricted },
          request: rpc,
          response,
          audit,
        });
        return;
      }

      if (pathname === '/api/ingest' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) {
          sendJson(res, 400, { error: 'Field "text" is required.' });
          return;
        }
        const filename = typeof body.filename === 'string' && body.filename.trim()
          ? body.filename.trim()
          : `note-${Date.now()}.md`;
        const tags = Array.isArray(body.tags)
          ? body.tags
          : String(body.tags || '').split(',').map((s) => s.trim()).filter(Boolean);
        const resIngest = lake.ingestDocument({
          text,
          filename,
          title: body.title || null,
          sourceType: body.sourceType || 'auto',
          scope: body.scope || null,
          cluster: body.cluster || null,
          tags,
          date: body.date || new Date().toISOString(),
        });
        if (lake.lakeFile) {
          lake.save();
        }
        sendJson(res, 201, {
          deduplicated: resIngest.deduplicated,
          source: resIngest.source,
          chunkCount: resIngest.chunks.length,
        });
        return;
      }

      if (req.method === 'GET') {
        serveStatic(res, publicDir, pathname);
        return;
      }

      sendJson(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      sendJson(res, 500, { error: err?.message || 'Internal server error' });
    }
  });

  return server;
}
