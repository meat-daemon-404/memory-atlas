import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ingestText, resolveLinks, parseFrontmatter } from '../src/core/ingestor.js';
import { MemoryLake } from '../src/core/index.js';

test('parseFrontmatter parses scalar and array fields', () => {
  const { meta, body } = parseFrontmatter(`---
title: Architecture Notes
date: 2026-12-20
scope: work
tags: [arch, mcp, privacy]
---

# Heading
Hello world.`);
  assert.equal(meta.title, 'Architecture Notes');
  assert.equal(meta.scope, 'work');
  assert.deepEqual(meta.tags, ['arch', 'mcp', 'privacy']);
  assert.match(body, /^# Heading/);
});

test('ingestText extracts markdown chunks, tags, wikilinks, entities, and deduplicates by hash', () => {
  const lake = new MemoryLake({ autoLoad: false });
  const doc = {
    filename: 'notes/design.md',
    text: `---
title: Design Memo
date: 2026-12-25
scope: project
tags: [design]
---

# Design Memo

Collaborate with @alice on \`MemoryLake\` and link [[Privacy Spec]]. #architecture

## Details

Uses SHA-256 content addressing for idempotent ingestion.`,
  };

  const first = lake.ingestDocument(doc);
  assert.equal(first.deduplicated, false);
  assert.equal(first.source.sourceType, 'markdown');
  assert.equal(first.source.scope, 'project');
  assert.ok(first.source.tags.includes('design'));
  assert.ok(first.source.tags.includes('architecture'));
  assert.ok(first.source.outlinkTargets.includes('Privacy Spec'));
  assert.ok(first.chunks.length >= 2);
  assert.ok(first.chunks[0].entities.includes('@alice'));

  const second = lake.ingestDocument(doc);
  assert.equal(second.deduplicated, true);
  assert.equal(second.source.id, first.source.id);
});

test('ingestText parses git logs, code summaries, and jsonl transcripts', () => {
  const gitRes = ingestText({
    filename: 'repo.gitlog',
    text: `commit 1234567890abcdef1234567890abcdef12345678
Author: Dev <dev@example.invalid>
Date: Mon Dec 28 10:00:00 2026 +0000

    feat: add bm25 scorer

commit abcdef1234567890abcdef1234567890abcdef12
Author: Dev <dev@example.invalid>
Date: Tue Dec 29 10:00:00 2026 +0000

    fix: tighten scope check`,
  });
  assert.equal(gitRes.source.sourceType, 'git');
  assert.equal(gitRes.chunks.length, 2);

  const codeRes = ingestText({
    filename: 'engine.js',
    text: `export function computeScore(tf) { return tf * 1.5; }\nexport class IndexStore {}`,
  });
  assert.equal(codeRes.source.sourceType, 'code');
  assert.match(codeRes.chunks[0].text, /computeScore/);

  const transcriptRes = ingestText({
    filename: 'sync.jsonl',
    text: [
      '{"timestamp":"2026-12-26T10:00:00Z","speaker":"@alice","text":"Kickoff meeting"}',
      '{"timestamp":"2026-12-26T10:05:00Z","speaker":"@bob","text":"Agreed on scope rules"}',
    ].join('\n'),
  });
  assert.equal(transcriptRes.source.sourceType, 'transcript');
  assert.match(transcriptRes.chunks[0].text, /@alice: Kickoff meeting/);
});

test('ingestText auto-promotes un-scoped sensitive documents to restricted', () => {
  const res = ingestText({
    filename: 'ops/.env.local',
    text: 'OPENAI_KEY=sk-demo-0000FAKE1234567890abcdef',
  });
  assert.equal(res.source.scope, 'restricted');
  assert.equal(res.source.hasSecrets, true);
  assert.ok(res.source.redactionCount >= 1);
});

test('resolveLinks connects wikilinks across documents', () => {
  const a = ingestText({ filename: 'a.md', text: '# Alpha\nSee [[Beta]].' }).source;
  const b = ingestText({ filename: 'b.md', text: '# Beta\nReferenced by Alpha.' }).source;
  const edges = resolveLinks([a, b]);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].sourceId, a.id);
  assert.equal(edges[0].targetId, b.id);
});

test('ingestText extracts CJK hashtags and ignores # comments inside fenced code blocks', () => {
  const res = ingestText({
    filename: 'notes/zh-fence.md',
    scope: 'project',
    text: `# 架构笔记\n这是关于 #架构设计 和 #性能优化 的笔记。\n\n\`\`\`python\n# not a heading\nx = 1\n\`\`\`\n\n收尾段落。`,
  });
  assert.equal(res.chunks.length, 1);
  assert.equal(res.chunks[0].heading, '架构笔记');
  assert.ok(res.source.tags.includes('架构设计'));
  assert.ok(res.source.tags.includes('性能优化'));
});
