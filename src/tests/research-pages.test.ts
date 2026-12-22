import assert from 'node:assert/strict';
import test from 'node:test';
import { extractPage, passage, publicAddress, publicUrl } from '../engine/rag/public-page.js';
import { OpenAISearchProvider, type SearchUsage } from '../engine/rag/openai-search.js';
import { InMemoryResearchCache } from '../engine/workers/researcher/research/research-cache.js';
import { runWebResearch } from '../workflows/web-research.js';
import { EvidenceLedger } from '../engine/workers/researcher/research/evidence-ledger.js';

const url = 'https://example.com/article';
const query = { eventId: 'event-1', actorId: 'alice', conversationId: 'thread', text: 'observations', minSources: 1 };

test('page reader removes boilerplate before clipping and supports verifiable late passages', () => {
  const page = extractPage(url, '<html><title>Example</title><body><nav>' + 'menu'.repeat(61000) +
    '</nav><main><script>ignore</script><h1>Evidence</h1><p>' + 'boring '.repeat(500) +
    '</p><p>Observations showed a distinct peak.</p></main></body></html>', 'text/html');
  assert.equal(page.truncated, false);
  assert.doesNotMatch(page.content, /menu|ignore/);
  const text = passage(page.content, query.text, 420);
  assert.ok(page.content.includes(text));
  assert.match(text, /distinct peak/);
  const ledger = new EvidenceLedger();
  ledger.recordFetch(url, text, page.retrievedAt, page.digest, true);
  assert.match(JSON.stringify(ledger.serialize()), /"pageDigest":"[a-f0-9]{64}"/);
  assert.throws(() => extractPage(url, 'binary', 'application/octet-stream'));
  assert.throws(() => extractPage(url, '<title>Access denied</title>Not available', 'text/html'));
});

test('page reader accepts public network destinations only, including on redirects', () => {
  for (const raw of ['file:///etc/sim-one', 'http://localhost/', 'http://127.1/', 'http://[::1]/',
    'https://user:pass@example.com/', 'http://[::ffff:127.0.0.1]/', 'https://example.com:8080']) {
    assert.throws(() => publicUrl(raw), raw);
  }
  for (const ip of ['10.0.0.3', '192.168.0.1', '169.254.169.254', 'fc00::1', '0.0.0.0', '::']) {
    assert.equal(publicAddress(ip), false, ip);
  }
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(publicUrl(url + '#heading').href, url);
});

test('OpenAI uses hosted search, counts usage, ignores generated prose and limits paid calls', async () => {
  const usage: SearchUsage[] = [];
  const provider = new OpenAISearchProvider('test-key', 'gpt-5.4-mini', entry => usage.push(entry), async (target, init) => {
    assert.equal(target, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.store, false);
    assert.equal(body.max_tool_calls, 1);
    assert.deepEqual(body.tools, [{ type: 'web_search' }]);
    return Response.json({ id: 'resp_example', usage: { input_tokens: 100, output_tokens: 20 }, output: [
      { type: 'web_search_call', action: { type: 'search', sources: [{ url }, { url: 'http://127.0.0.1' }] } },
      { type: 'message', content: [{ text: 'fabricated quote', annotations: [
        { type: 'url_citation', url: url + '?utm_source=openai', title: 'Example' },
      ] }] },
    ] });
  });
  const results = await provider.retrieve(query);
  assert.equal(results.length, 1);
  assert.equal(results[0].metadata?.url, url);
  assert.doesNotMatch(JSON.stringify(results), /fabricated|test-key/);
  assert.equal(usage[0].searches, 1);
  assert.equal(usage[0].inputTokens, 100);
  await assert.rejects(provider.retrieve(query), /budget/);
});

function fixture(name: string, failure = false) {
  return {
    id: 'web-search' as const, name,
    async retrieve() {
      return [{ id: name, title: name, provider: 'web-search' as const, content: 'only a snippet',
        score: 0.8, metadata: { provider: name, url: url + '/' + name } }];
    },
    async fetchPage(link: string) {
      if (failure) throw new Error('unavailable');
      return extractPage(link, 'verified article content', 'text/plain');
    },
  };
}

test('failed downloads stay out of evidence and trigger one fallback within budget', async () => {
  const cache = new InMemoryResearchCache();
  const options = { cache, webProvider: fixture('duckduckgo', true), fallbackProvider: fixture('openai-test') };
  const result = await runWebResearch(query, options);
  assert.deepEqual(result.providersTried, ['duckduckgo', 'openai-test']);
  assert.deepEqual(result.pages, { attempted: 2, read: 1, failed: 1 });
  assert.equal(result.sources[0].content, 'verified article content');
  assert.equal(result.leads.length, 1);
  assert.equal(result.sources[0].evidenceType, 'page');
  const again = await runWebResearch(query, options);
  assert.equal(again.cache.pageHits, 1);
  const disabled = await runWebResearch({ ...query, webFetch: 'never' }, options);
  assert.equal(disabled.sources.length, 0);
  assert.deepEqual(disabled.providersTried, ['duckduckgo']);
  const limited = await runWebResearch({ ...query, maxQueries: 1 }, options);
  assert.deepEqual(limited.providersTried, ['duckduckgo', 'openai-test']);
  assert.deepEqual(limited.queriesRun, [query.text]);
  assert.equal(limited.status, 'completed');
  const exhausted = await runWebResearch({ ...query, maxFetches: 1 }, options);
  assert.equal(exhausted.status, 'no_results');
  assert.deepEqual(exhausted.providersTried, ['duckduckgo']);
});

test('basic research can reuse its single query after provider failure without requiring paid search', async () => {
  const basic = { ...query, depth: 'basic' as const };
  const options = {
    cache: new InMemoryResearchCache(),
    webProvider: { ...fixture('duckduckgo'), async retrieve(): Promise<never> { throw new Error('unavailable'); } },
  };
  const free = await runWebResearch(basic, options);
  assert.equal(free.status, 'no_results');
  assert.deepEqual(free.providersTried, ['duckduckgo']);
  const result = await runWebResearch(basic, { ...options, fallbackProvider: fixture('openai-test') });
  assert.deepEqual(result.providersTried, ['duckduckgo', 'openai-test']);
  assert.deepEqual(result.queriesRun, [query.text]);
  assert.equal(result.pages.read, 1);
  assert.equal(result.status, 'completed');
});

test('sufficient DuckDuckGo evidence avoids the paid provider', async () => {
  const result = await runWebResearch(query, {
    cache: new InMemoryResearchCache(), webProvider: fixture('duckduckgo'), fallbackProvider: fixture('openai-test'),
  });
  assert.deepEqual(result.providersTried, ['duckduckgo']);
  assert.deepEqual(result.usage, []);
  assert.equal(result.sources[0].content, 'verified article content');
});
