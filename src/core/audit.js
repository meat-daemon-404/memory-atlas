/**
 * Append-only local audit log for every MCP query and policy decision.
 * Persists as JSONL when filePath is configured.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class AuditLogger {
  constructor({ filePath = null, maxMemoryEntries = 500 } = {}) {
    this.filePath = filePath;
    this.maxMemoryEntries = maxMemoryEntries;
    this.entries = [];
    if (this.filePath) {
      this._load();
    }
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const lines = fs.readFileSync(this.filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-this.maxMemoryEntries)) {
        try {
          parsed.push(JSON.parse(line));
        } catch {
          // Skip malformed line gracefully
        }
      }
      this.entries = parsed;
    } catch {
      this.entries = [];
    }
  }

  record({
    channel = 'mcp',
    client = 'unknown',
    tool = 'unknown',
    callerScope = null,
    requestedScope = null,
    target = null,
    decision = 'allow',
    reason = null,
    resultCount = 0,
    redactionsApplied = 0,
    durationMs = 0,
  } = {}) {
    const entry = {
      id: `aud_${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      channel,
      client: String(client || 'unknown'),
      tool: String(tool || 'unknown'),
      callerScope: callerScope || 'none',
      requestedScope: requestedScope || callerScope || 'none',
      target: target != null ? String(target).slice(0, 160) : null,
      decision: decision === 'deny' ? 'deny' : 'allow',
      reason: reason || null,
      resultCount: Number.isFinite(resultCount) ? resultCount : 0,
      redactionsApplied: Number.isFinite(redactionsApplied) ? redactionsApplied : 0,
      durationMs: Number(Number(durationMs || 0).toFixed(2)),
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxMemoryEntries) {
      this.entries.splice(0, this.entries.length - this.maxMemoryEntries);
    }

    if (this.filePath) {
      try {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        // Keep in-memory entry even if disk write fails
      }
    }

    return entry;
  }

  list({ limit = 100, decision = null } = {}) {
    const filtered = decision
      ? this.entries.filter((entry) => entry.decision === decision)
      : this.entries;
    return filtered.slice(-Math.max(1, Number(limit) || 100)).reverse();
  }

  clear() {
    this.entries = [];
    if (this.filePath && fs.existsSync(this.filePath)) {
      fs.writeFileSync(this.filePath, '', 'utf8');
    }
  }
}
