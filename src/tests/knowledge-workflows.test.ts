import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { githubPage } from '../engine/tools/github-research-tool.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from '../engine/rag/portable-index.js';
import { currentDocument, createKnowledgeTools } from '../engine/tools/rag-tool.js';
import { extractPage } from '../engine/rag/public-page.js';
import { retrieveContext } from '../workflows/retrieval.js';
import type { RagProviderKind } from '../core/types/index.js';

const query = { eventId: 'active', text: 'project', actorId: 'owner', conversationId: 'local' };

test('delegates receive only read tools with no identity or provider overrides', async () => {
  for (const caller of ['researcher', 'coding-worker'] as const) {
    const tools = createKnowledgeTools(caller, {});
    assert.deepEqual(tools.map(t => t.name), ['retrieve_context', 'search_doc_index']);
    for (const tool of tools) {
      const data = tool.name === 'retrieve_context' ? { text: 'topic' } : { query: 'topic' };
      const schema = tool.input as v.GenericSchema;
      assert.ok(v.safeParse(schema, data).success);
      for (const key of ['eventId', 'role', 'caller', 'providers', 'collection', 'projectId']) {
        assert.equal(v.safeParse(schema, { ...data, [key]: 'override' }).success, false);
      }
      await assert.rejects(async () => tool.run({ data } as never), /active trusted event/);
    }
    for (const kind of ['memory', 'structured-memory'] as const) {
      await assert.rejects(retrieveContext({ ...query, caller, providers: [kind] }, { providers: [] }), /private memory/i);
    }
  }
  for (const caller of ['orchestrator', 'coding-worker'] as const) {
    for (const kind of ['web-search', 'github'] as const) {
      await assert.rejects(retrieveContext({ ...query, caller, providers: [kind] }, { providers: [] }), /restricted/);
    }
  }
});

test('mixed retrieval uses provider ranks, preserving provenance and exposing partial failures', async () => {
  const providers: RagProviderKind[] = ['portable-index', 'document-index', 'future-vector'];
  const result = await retrieveContext({ ...query, providers, caller: 'orchestrator', limit: 2 }, {
    providers: providers.map(id => ({
      id,
      async retrieve() {
        if (id === 'future-vector') throw new Error('unavailable');
        return [1, 2].map(n => ({
          provider: id, id: String(n), title: 'Passage', content: 'Text',
          score: id === 'document-index' ? 9 - n : 0.2 / n, metadata: { source: id },
        }));
      },
    })),
  });
  assert.deepEqual(result.contexts.map(c => [c.metadata?.source, c.id]), [['portable-index', '1'], ['document-index', '1']]);
  assert.equal(result.metadata?.providerFailures?.[0].message, 'unavailable');
});

test('GitHub file references resolve once to immutable public evidence', async () => {
  const calls: string[] = [];
  const sha = 'b'.repeat(40);
  const file = { repository: 'owner/project', ref: 'v1', path: 'docs/a b.md', kind: 'file' as const, text: 'docs' };
  const read = async (url: string) => {
    calls.push(url);
    return extractPage(url, url.includes('/commits/') ? sha : 'A public file.', 'text/plain');
  };
  const page = await githubPage(file, read);
  assert.deepEqual(calls, ['https://api.github.com/repos/owner/project/commits/v1',
    'https://raw.githubusercontent.com/owner/project/' + sha + '/docs/a%20b.md']);
  assert.equal(page.url, calls[1]);
  await assert.rejects(githubPage({ ...file, path: '../other' }, read));
  assert.equal(calls.length, 2);
  for (const [kind, path] of [['issue', 'issues/4'], ['pull', 'pulls/4'], ['release', 'releases/tags/v1']] as const) {
    const result = await githubPage({ ...file, kind, number: 4 }, read);
    assert.equal(result.url, 'https://api.github.com/repos/owner/project/' + path);
  }
});

test('workspace hits are withheld after edits or deletion and cannot leave the indexed root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-knowledge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'contract.md');
  const hit = { id: '1', title: 'contract', provider: 'document-index' as const, content: 'original', score: 1,
    metadata: { source: 'project_file', relativePath: 'contract.md', contentHash: hash('original') } };
  await writeFile(path, hit.content);
  assert.equal(await currentDocument(hit, root), true);
  await writeFile(path, 'edited');
  assert.equal(await currentDocument(hit, root), false);
  await rm(path);
  assert.equal(await currentDocument(hit, root), false);
  hit.metadata.relativePath = '../other';
  assert.equal(await currentDocument(hit, root), false);
});
