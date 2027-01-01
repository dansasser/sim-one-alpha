import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LanceDbKnowledgeStore } from '../engine/rag/knowledge-store.js';
import { LanceDbVectorStore } from '../engine/rag/vector/lance-db-store.js';

const fakeEmbeddingClient = {
  async embed(): Promise<number[]> {
    return new Array(384).fill(0.1);
  },
  async embedBatch(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array(384).fill(0.1));
  },
  async embedWithOutcome(): Promise<{ ok: true; result: { vector: number[]; provider: 'onnx-local'; modelId: string } }> {
    return { ok: true, result: { vector: new Array(384).fill(0.1), provider: 'onnx-local' as const, modelId: 'all-minilm-l6-v2' } };
  },
  async embedBatchWithOutcome(texts: string[]): Promise<{ ok: true; result: { vectors: number[][]; provider: 'onnx-local'; modelId: string } }> {
    return { ok: true, result: { vectors: texts.map(() => new Array(384).fill(0.1)), provider: 'onnx-local' as const, modelId: 'all-minilm-l6-v2' } };
  },
};

function createTestStore() {
  const dir = mkdtempSync(join(tmpdir(), 'gorombo-kb-test-'));
  const vectorStore = new LanceDbVectorStore({ path: dir });
  const store = new LanceDbKnowledgeStore({ vectorStore, embeddingClient: fakeEmbeddingClient });
  return { store, dir };
}

test('first write without tags preserves an empty list alongside subsequent tagged knowledge', async t => {
  const { store, dir } = createTestStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = { title: 'Preference', content: 'Delegate directly', actorId: 'owner',
    conversationId: 'desktop', source: 'agent_tool', createdBy: 'owner' };
  const first = await store.add(input);
  const second = await store.add({ ...input, title: 'Follow up', content: 'Verify results', tags: ['work'] });
  const reopened = new LanceDbVectorStore({ path: dir });
  const hits = await reopened.search('knowledge_base', new Array(384).fill(0.1), { limit: 2 });
  assert.equal(hits.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(hits.find(h => h.id === first.id)?.metadata.tags)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(hits.find(h => h.id === second.id)?.metadata.tags)), ['work']);
});

test('project-filtered vector and keyword reads keep legacy entries unassigned after upgrade', async t => {
  const { store, dir } = createTestStore();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const index = new LanceDbVectorStore({ path: dir });
  const text = 'isolationmarker';
  const vector = new Array(384).fill(0.1);
  await index.upsert('knowledge_base', [{
    id: 'legacy', chunk_key: 'legacy', source: 'agent_knowledge', title: text, content: text,
    actor_id: 'owner', conversation_id: 'tui', vector,
    metadata: { tags: ['old'], source: 'agent_tool', createdBy: 'owner' },
    updated_at: new Date().toISOString(),
  }]);
  const input = { title: text, content: text, actorId: 'owner', conversationId: 'tui',
    source: 'agent_tool', createdBy: 'owner' };
  const scope = { filters: { actor_id: 'owner', conversation_id: 'tui', project_id: 'original' } };
  assert.deepEqual(await index.search('knowledge_base', vector, scope), []);
  assert.deepEqual(await index.searchKeyword('knowledge_base', text, scope), []);
  const first = await store.add({ ...input, projectId: 'original' });
  const next = await store.add({ ...input, projectId: 'other' });
  const reopened = new LanceDbVectorStore({ path: dir });
  for (const [project, expected] of [['original', first.id], ['other', next.id], ['', 'legacy']]) {
    const opts = { filters: { actor_id: 'owner', conversation_id: 'tui', project_id: project } };
    assert.deepEqual((await reopened.search('knowledge_base', vector, opts)).map(row => row.id), [expected]);
    assert.deepEqual((await reopened.searchKeyword('knowledge_base', text, opts)).map(row => row.id), [expected]);
  }
});

test('LanceDbKnowledgeStore adds a vectorized knowledge record', async () => {
  const { store, dir } = createTestStore();

  try {
    const record = await store.add({
      title: 'Project convention',
      content: 'Use kebab-case for file names.',
      source: 'agent_tool',
      actorId: 'kb-actor',
      conversationId: 'kb-conversation',
      tags: ['conventions'],
      createdBy: 'kb-actor',
    });

    assert.equal(record.title, 'Project convention');
    assert.equal(record.source, 'agent_tool');
    assert.equal(record.createdBy, 'kb-actor');
    assert.deepEqual(record.tags, ['conventions']);
    assert.ok(record.id.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
