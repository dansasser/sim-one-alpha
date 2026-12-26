import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectionId, portableBridgePath, PortableIndex, retentionProposal } from '../engine/rag/portable-index.js';
import { DuckDuckGoSearchProvider } from '../engine/rag/duckduckgo.js';
import { extractPage } from '../engine/rag/public-page.js';
import type { NormalizedMessageEvent } from '../core/types/index.js';
import type { ResearchRunRecord } from '../engine/workers/researcher/research/research-run-store.js';

test('the Doc Index bridge follows the loaded package in a split preview and the source tree in development', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'split-layout-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const home = join(dir, 'local', '.gorombo');
  const pkg = join(dir, 'build', 'sim-one-alpha');
  const bridge = 'engine/rag/portable/bridge.py';
  await mkdir(join(pkg, 'engine/rag/portable'), { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'sim-one-alpha' }));
  await writeFile(join(pkg, bridge), '');
  assert.equal(portableBridgePath(join(pkg, 'orchestrator.mjs'), home), join(pkg, bridge));
  assert.equal(portableBridgePath(join(home, 'sim-one-alpha/app.mjs'), home), join(home, 'sim-one-alpha', bridge));
  assert.equal(portableBridgePath(import.meta.url, home), join(process.cwd(), 'src', bridge));
});

test('DuckDuckGo topic discovery accepts external leads, keeps site restrictions and excludes provider pages', async () => {
  const calls: string[] = [];
  const provider = new DuckDuckGoSearchProvider(async target => {
    const url = new URL(String(target));
    calls.push(url.hostname);
    if (url.hostname !== 'api.duckduckgo.com') return new Response('', { status: 202 });
    return Response.json({
      Heading: 'A moon', AbstractURL: 'https://example.com/moon', AbstractText: 'Lead only',
      Results: [{ FirstURL: 'https://duckduckgo.com/c/topic' }, { FirstURL: 'http://127.0.0.1/' }],
    });
  });
  const q = { eventId: 'e', actorId: 'a', conversationId: 'c', text: 'A moon' };
  const leads = await provider.retrieve(q);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].metadata?.searchRoute, 'instant-answer');
  assert.equal(leads[0].metadata?.evidenceType, 'search-snippet');
  await assert.rejects(provider.retrieve({ ...q, text: 'site:example.com A moon' }));
  assert.equal(calls.filter(host => host === 'api.duckduckgo.com').length, 1);
});

test('MediaWiki evidence begins at the article and preserves visible link labels', () => {
  const result = extractPage('https://example.com', '<main>Languages<div id="mw-content-text"><div class="mw-parser-output"><table class="infobox"><tr><td>box</td></tr></table><p>Orbits <a href="/planet">Saturn</a>.</p></div></div></main>', 'text/html');
  assert.equal(result.content, 'Orbits Saturn.');
});

test('research needs fresh page evidence, coverage, minimum score and a completed task', () => {
  const url = 'https://example.org/a';
  const today = new Date().toISOString();
  const record = { status: 'completed', state: { graph: { goal: 'What increase was measured?' }, ledger: {
    fetches: [{ url, pageDigest: 'a', contentDigest: 'b', retrievedAt: today }],
    citations: [{ id: 'c1', url, status: 'verified', passage: 'The agency measured a large increase.', digestAtCite: 'b' }],
    claims: [{ text: 'Increase', citationIds: ['c1'], unsupported: false }],
  } } } as unknown as ResearchRunRecord;
  assert.equal(retentionProposal(record, {}).summary.eligible, true);
  assert.equal(retentionProposal(record, { GOROMBO_DOC_INDEX_MIN_SCORE: 90 }).summary.eligible, false);
  assert.equal(retentionProposal(record, {}, Date.now() + 8 * 86400000).summary.eligible, false);
  record.state.ledger.claims[0].unsupported = true;
  assert.equal(retentionProposal(record, {}).summary.eligible, false);
  record.state.ledger.claims[0].unsupported = false;
  record.state.ledger.fetches[0].pageDigest = undefined;
  assert.equal(retentionProposal(record, {}).summary.eligible, false);
});

test('portable drop, ONNX vectors, restart, scope isolation, deduplication, update and deletion', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'doc-index-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const env = { GOROMBO_RUNTIME_ROOT: join(temp, '.gorombo') };
  const event = { connector: 'tui', actor: { id: 'owner' }, conversation: { id: 'local' } } as NormalizedMessageEvent;
  const key = collectionId(event, env);
  const store = new PortableIndex(env, key);
  const other = collectionId(event, { ...env, GOROMBO_CODING_PROJECT_ID: 'other' });
  assert.notEqual(key, other);
  assert.notEqual(key, collectionId({ ...event, actor: { ...event.actor, id: 'other' } }, env));
  await mkdir(join(store.root, 'drop'), { recursive: true });
  const file = 'colors.md';
  const path = join(store.root, 'drop', file);
  await writeFile(path, '# Paint color\nThe observatory dome is painted emerald green.\n## Site\nThe site is in Tulsa.');
  await assert.rejects(store.ingest('../colors.md'));
  const first = await store.ingest(file);
  assert.equal(first.chunks, 2);
  assert.equal(first.dimensions, 384);
  assert.equal((await store.ingest(file)).status, 'duplicate');
  assert.equal((await new PortableIndex(env, other).search('observatory dome')).hits.length, 0);
  const reopened = new PortableIndex(env, key);
  assert.match((await reopened.search('observatory dome paint color')).hits[0].passage, /emerald green/);
  await writeFile(path, '# Paint color\nThe observatory dome is now silver.');
  assert.equal((await reopened.ingest(file)).status, 'updated');
  assert.match((await store.search('observatory dome paint color')).hits[0].passage, /silver/);
  assert.equal((await store.remove(first.id)).status, 'removed');
  assert.equal((await reopened.search('observatory dome paint color')).hits.length, 0);
  for (const [name, table] of [['index.db', 'chunks'], ['relations.db', 'rel_chunks']]) {
    const db = new DatabaseSync(join(store.root, name), { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n, 0); }
    finally { db.close(); }
  }
});

test('same URL retains separate findings, refreshes exact duplicates and marks stale evidence', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'same-source-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const env = { GOROMBO_RUNTIME_ROOT: join(temp, '.gorombo'), GOROMBO_DOC_INDEX_MIN_RELEVANCE: '0' };
  const key = 'b'.repeat(24);
  const store = new PortableIndex(env, key);
  const url = 'https://raw.githubusercontent.com/test/repo/' + 'a'.repeat(40) + '/notes.md';
  const proposal = (passage: string, days: number) => retentionProposal({
    status: 'completed', taskId: 'research-test', state: { graph: { goal: 'Observatory measurements' }, ledger: {
      fetches: [{ url, pageDigest: 'a', contentDigest: 'b', retrievedAt: new Date(Date.now() - days * 86400000).toISOString() }],
      citations: [{ id: 'c1', url, status: 'verified', passage, digestAtCite: 'b' }],
      claims: [{ text: passage, citationIds: ['c1'], unsupported: false }],
    } },
  } as unknown as ResearchRunRecord, env);
  const a = 'The observatory elevation is 640 metres.';
  const b = 'The observatory dome diameter is 12 metres.';
  const first = proposal(a, 3);
  const second = proposal(b, 0);
  assert.equal(first.summary.points.source, 15);
  assert.notEqual(first.summary.id, second.summary.id);
  assert.equal((await store.retain(first.document)).status, 'retained');
  assert.equal((await store.retain(second.document)).status, 'retained');
  const short = new PortableIndex({ ...env, GOROMBO_DOC_INDEX_MAX_AGE_DAYS: '1' }, key);
  const before = await short.search('observatory measurements');
  assert.equal(before.hits.length, 2);
  assert.equal(before.hits.find(hit => hit.id === first.summary.id)?.provenance.stale, true);
  assert.equal((await store.retain(proposal(a, 0).document)).status, 'duplicate');
  assert.ok((await short.search('observatory')).hits.every(h => h.provenance.stale === false));
  const strict = new PortableIndex({ ...env, GOROMBO_DOC_INDEX_MIN_RELEVANCE: '100' }, key);
  assert.equal((await strict.search('fruit')).hits.length, 0);
  await store.remove(first.summary.id);
  assert.deepEqual((await store.search('observatory')).hits.map(h => h.id), [second.summary.id]);
});
