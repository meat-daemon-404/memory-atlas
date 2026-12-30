/**
 * Read-only stdio JSON-RPC 2.0 MCP Server for Memory Atlas.
 *
 * Exposes 5 privacy-scoped tools:
 * - memory_search
 * - memory_get_chunk
 * - memory_timeline
 * - memory_list_sources
 * - memory_stats
 *
 * Hard guarantees:
 * 1. Read-only: no mutation tools are registered.
 * 2. Default-deny scope enforcement: caller cannot escalate above maxScope.
 * 3. Secret scrubbing is ALWAYS enabled on MCP responses.
 * 4. Every tool call is recorded in the local audit trail.
 */

import { authorizeScopeRequest, normalizeScope } from './privacy.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = Object.freeze([
  {
    name: 'memory_search',
    description: 'Search local personal footprint chunks using BM25 + recency + tag boost, strictly bounded by caller privacy scope with automatic secret redaction.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (supports "quoted phrases" and #tag filters).' },
        mode: { type: 'string', enum: ['hybrid', 'bm25', 'recency'], description: 'Ranking fusion mode (default hybrid).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum chunks to return (default 8).' },
        sourceType: { type: 'string', enum: ['all', 'markdown', 'git', 'code', 'transcript'], description: 'Filter by source type.' },
        tag: { type: 'string', description: 'Filter to chunks containing this tag.' },
        since: { type: 'string', description: 'ISO date lower bound (inclusive).' },
        until: { type: 'string', description: 'ISO date upper bound (inclusive).' },
        scope: { type: 'string', enum: ['public', 'project', 'work', 'personal', 'restricted'], description: 'Optional narrowed scope (cannot exceed caller maxScope).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_get_chunk',
    description: 'Fetch a single scrubbed footprint chunk by ID with scoped backlinks, outlinks, and citation string.',
    inputSchema: {
      type: 'object',
      properties: {
        chunkId: { type: 'string', description: 'Chunk identifier (chk_...).' },
        scope: { type: 'string', enum: ['public', 'project', 'work', 'personal', 'restricted'], description: 'Optional narrowed scope (cannot exceed caller maxScope).' },
      },
      required: ['chunkId'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_timeline',
    description: 'Return chronologically ordered footprint entries within the caller privacy scope.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'ISO date lower bound.' },
        until: { type: 'string', description: 'ISO date upper bound.' },
        sourceType: { type: 'string', enum: ['all', 'markdown', 'git', 'code', 'transcript'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        scope: { type: 'string', enum: ['public', 'project', 'work', 'personal', 'restricted'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_list_sources',
    description: 'List indexed footprint sources visible under the caller privacy scope.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceType: { type: 'string', enum: ['all', 'markdown', 'git', 'code', 'transcript'] },
        scope: { type: 'string', enum: ['public', 'project', 'work', 'personal', 'restricted'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_stats',
    description: 'Return scoped statistics (source counts, chunk counts, top tags, visible backlinks) without leaking restricted counts.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['public', 'project', 'work', 'personal', 'restricted'] },
      },
      additionalProperties: false,
    },
  },
]);

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

function toolPayload(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError,
  };
}

export class MemoryMcpServer {
  constructor({
    lake,
    maxScope = 'project',
    allowRestricted = false,
    clientName = 'stdio-mcp-client',
    channel = 'mcp',
  }) {
    if (!lake) throw new Error('MemoryMcpServer requires a MemoryLake instance.');
    this.lake = lake;
    this.maxScope = normalizeScope(maxScope);
    this.allowRestricted = Boolean(allowRestricted);
    this.clientName = clientName;
    this.channel = channel;
  }

  _executeTool(name, rawArgs) {
    const started = performance.now();
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const auth = authorizeScopeRequest(this.maxScope, args.scope, {
      allowRestricted: this.allowRestricted,
    });

    const recordAudit = (fields) => this.lake.audit.record({
      channel: this.channel,
      client: this.clientName,
      tool: name,
      callerScope: this.maxScope,
      requestedScope: args.scope || this.maxScope,
      durationMs: performance.now() - started,
      ...fields,
    });

    if (!auth.allowed) {
      const audit = recordAudit({
        target: args.query || args.chunkId || null,
        decision: 'deny',
        reason: auth.reason,
        resultCount: 0,
        redactionsApplied: 0,
      });
      return {
        result: toolPayload({ error: 'SCOPE_DENIED', message: auth.reason, callerScope: this.maxScope }, true),
        audit,
      };
    }

    const scopeOpts = {
      callerScope: auth.effectiveScope,
      allowRestricted: this.allowRestricted,
      scrub: true, // Always enforce secret scrubbing on MCP output
    };

    if (name === 'memory_search') {
      if (typeof args.query !== 'string') {
        const audit = recordAudit({ decision: 'deny', reason: 'Missing required string parameter "query".' });
        return { result: toolPayload({ error: 'INVALID_PARAMS', message: 'Parameter "query" must be a string.' }, true), audit };
      }
      const res = this.lake.search(args.query, {
        ...scopeOpts,
        mode: args.mode || 'hybrid',
        limit: Math.min(50, Math.max(1, Number(args.limit) || 8)),
        sourceType: args.sourceType || null,
        tag: args.tag || null,
        since: args.since || null,
        until: args.until || null,
      });
      const payload = {
        query: args.query,
        scope: auth.effectiveScope,
        callerScope: this.maxScope,
        resultCount: res.results.length,
        redactionsApplied: res.redactionsApplied,
        results: res.results.map((r) => ({
          chunkId: r.chunk.id,
          sourceId: r.chunk.sourceId,
          title: r.chunk.title,
          heading: r.chunk.heading,
          sourceType: r.chunk.sourceType,
          scope: r.chunk.scope,
          date: r.chunk.date,
          score: r.score,
          tags: r.chunk.tags,
          snippet: r.snippet,
          redactions: r.chunk.redactions,
          citation: `[${r.chunk.title} · ${r.chunk.heading}] (${r.chunk.sourceType}, ${String(r.chunk.date).slice(0, 10)}, id:${r.chunk.id})`,
        })),
      };
      const audit = recordAudit({
        target: args.query,
        decision: 'allow',
        resultCount: payload.resultCount,
        redactionsApplied: payload.redactionsApplied,
      });
      return { result: toolPayload(payload, false), audit };
    }

    if (name === 'memory_get_chunk') {
      if (typeof args.chunkId !== 'string' || !args.chunkId.trim()) {
        const audit = recordAudit({ decision: 'deny', reason: 'Missing required string parameter "chunkId".' });
        return { result: toolPayload({ error: 'INVALID_PARAMS', message: 'Parameter "chunkId" is required.' }, true), audit };
      }
      const res = this.lake.getChunk(args.chunkId.trim(), scopeOpts);
      if (res.denied) {
        const audit = recordAudit({
          target: args.chunkId,
          decision: 'deny',
          reason: res.reason,
          resultCount: 0,
        });
        return { result: toolPayload({ error: 'SCOPE_DENIED', message: res.reason, callerScope: this.maxScope }, true), audit };
      }
      if (!res.found) {
        const audit = recordAudit({ target: args.chunkId, decision: 'allow', reason: 'not_found', resultCount: 0 });
        return { result: toolPayload({ error: 'NOT_FOUND', chunkId: args.chunkId }, true), audit };
      }
      const payload = {
        chunkId: res.chunk.id,
        sourceId: res.chunk.sourceId,
        title: res.chunk.title,
        heading: res.chunk.heading,
        sourceType: res.chunk.sourceType,
        scope: res.chunk.scope,
        date: res.chunk.date,
        tags: res.chunk.tags,
        entities: res.chunk.entities,
        text: res.chunk.text,
        citation: res.citation,
        redactions: res.chunk.redactions,
        redactionsApplied: res.redactionsApplied,
        outlinks: res.outlinks,
        backlinks: res.backlinks,
      };
      const audit = recordAudit({
        target: args.chunkId,
        decision: 'allow',
        resultCount: 1,
        redactionsApplied: res.redactionsApplied,
      });
      return { result: toolPayload(payload, false), audit };
    }

    if (name === 'memory_timeline') {
      const res = this.lake.timeline({
        ...scopeOpts,
        since: args.since || null,
        until: args.until || null,
        sourceType: args.sourceType || null,
        limit: Math.min(100, Math.max(1, Number(args.limit) || 25)),
      });
      const payload = {
        scope: auth.effectiveScope,
        entryCount: res.entries.length,
        redactionsApplied: res.redactionsApplied,
        entries: res.entries,
      };
      const audit = recordAudit({
        target: `${args.since || '*'}..${args.until || '*'}`,
        decision: 'allow',
        resultCount: payload.entryCount,
        redactionsApplied: payload.redactionsApplied,
      });
      return { result: toolPayload(payload, false), audit };
    }

    if (name === 'memory_list_sources') {
      const res = this.lake.listSources({
        ...scopeOpts,
        sourceType: args.sourceType || null,
      });
      const payload = {
        scope: auth.effectiveScope,
        sourceCount: res.sources.length,
        sources: res.sources.map((s) => ({
          id: s.id,
          title: s.title,
          sourceType: s.sourceType,
          scope: s.scope,
          cluster: s.cluster,
          date: s.date,
          chunkCount: s.chunkCount,
          tags: s.tags,
        })),
      };
      const audit = recordAudit({
        target: args.sourceType || 'all',
        decision: 'allow',
        resultCount: payload.sourceCount,
        redactionsApplied: 0,
      });
      return { result: toolPayload(payload, false), audit };
    }

    if (name === 'memory_stats') {
      const st = this.lake.stats(scopeOpts);
      const payload = {
        scope: auth.effectiveScope,
        sources: st.sources,
        chunks: st.chunks,
        backlinks: st.backlinks,
        byType: st.byType,
        byScope: st.byScope,
        topTags: st.tags.slice(0, 10),
        readOnly: true,
        secretScrubbing: true,
      };
      const audit = recordAudit({
        target: 'stats',
        decision: 'allow',
        resultCount: 1,
        redactionsApplied: 0,
      });
      return { result: toolPayload(payload, false), audit };
    }

    const audit = recordAudit({
      decision: 'deny',
      reason: `Unknown tool "${name}".`,
    });
    return {
      result: null,
      error: jsonRpcError(null, -32601, `Unknown tool: ${name}`),
      audit,
    };
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 message.
   * Returns `{ response, audit }` where `response` is null for notifications.
   */
  handleMessage(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return {
        response: jsonRpcError(message?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.'),
        audit: null,
      };
    }

    const { id, method, params } = message;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return { response: null, audit: null };
    }

    if (method === 'initialize') {
      return {
        response: jsonRpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'memory-atlas',
            version: '1.0.0',
          },
          instructions: `Read-only privacy-scoped Memory Atlas MCP server. Max caller scope: ${this.maxScope || 'none (default-deny)'}.`,
        }),
        audit: null,
      };
    }

    if (method === 'ping') {
      return { response: jsonRpcResult(id, {}), audit: null };
    }

    if (method === 'tools/list') {
      return { response: jsonRpcResult(id, { tools: MCP_TOOLS }), audit: null };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      if (typeof toolName !== 'string') {
        return {
          response: jsonRpcError(id, -32602, 'Invalid params: tools/call requires string "name".'),
          audit: null,
        };
      }
      const outcome = this._executeTool(toolName, params.arguments);
      if (outcome.error) {
        return {
          response: jsonRpcError(id, outcome.error.error.code, outcome.error.error.message),
          audit: outcome.audit,
        };
      }
      return {
        response: isNotification ? null : jsonRpcResult(id, outcome.result),
        audit: outcome.audit,
      };
    }

    return {
      response: isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`),
      audit: null,
    };
  }

  /**
   * Run JSON-RPC 2.0 loop over readable/writable streams (default: stdio).
   * Supports both newline-delimited JSON (MCP default) and Content-Length framing.
   */
  attachStreams(input = process.stdin, output = process.stdout) {
    let buffer = Buffer.alloc(0);
    let framed = null;
    const HEADER_SEP = Buffer.from('\r\n\r\n', 'ascii');
    const CL_PREFIX = Buffer.from('Content-Length:', 'ascii');

    const writeMessage = (msg) => {
      if (!msg) return;
      const body = JSON.stringify(msg);
      if (framed) {
        const len = Buffer.byteLength(body, 'utf8');
        output.write(`Content-Length: ${len}\r\n\r\n${body}`);
      } else {
        output.write(`${body}\n`);
      }
    };

    const processText = (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeMessage(jsonRpcError(null, -32700, 'Parse error: invalid JSON.'));
        return;
      }
      const { response } = this.handleMessage(parsed);
      writeMessage(response);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);

      while (buffer.length > 0) {
        if (buffer.length >= CL_PREFIX.length && buffer.subarray(0, CL_PREFIX.length).equals(CL_PREFIX)) {
          framed = true;
          const sepIdx = buffer.indexOf(HEADER_SEP);
          if (sepIdx < 0) return;
          const header = buffer.subarray(0, sepIdx).toString('ascii');
          const match = header.match(/Content-Length:\s*(\d+)/i);
          if (!match) {
            buffer = buffer.subarray(sepIdx + 4);
            continue;
          }
          const len = Number(match[1]);
          const bodyStart = sepIdx + 4;
          if (buffer.length < bodyStart + len) return;
          const body = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
          buffer = buffer.subarray(bodyStart + len);
          processText(body);
          continue;
        }
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx < 0) return;
        framed = false;
        const line = buffer.subarray(0, nlIdx).toString('utf8');
        buffer = buffer.subarray(nlIdx + 1);
        processText(line);
      }
    };

    input.on('data', onData);
    input.on('end', () => {
      if (buffer.length > 0) {
        processText(buffer.toString('utf8'));
        buffer = Buffer.alloc(0);
      }
    });
    return () => input.off('data', onData);
  }
}
