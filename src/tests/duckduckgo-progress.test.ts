import assert from 'node:assert/strict';
import test from 'node:test';
import { DuckDuckGoSearchProvider } from '../engine/rag/duckduckgo.js';
import { createDefaultWebSearchProvider } from '../engine/rag/providers.js';
import { projectProgress } from '../engine/workers/worker-progress.js';

const query = { text: 'a test query', actorId: 'a', eventId: 'e', conversationId: 'c' };

test('DuckDuckGo is selectable without credentials and keeps snippets bound to their titles', async () => {
  assert.equal(createDefaultWebSearchProvider({ GOROMBO_WEB_SEARCH_PROVIDER: 'duckduckgo' }).name, 'duckduckgo');
  const provider = new DuckDuckGoSearchProvider(async (url, init) => {
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    assert.equal(new URL(String(url)).searchParams.get('q'), query.text);
    return new Response(`
      <a class="result-link" href="https://missing.example/">Missing</a>
      <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsource.example%2F" class='result-link'>A &amp; B</a>
      <table><tr><td class="result-snippet">Proof <b>here</b>.</td></tr></table>
    `);
  });
  const sources = await provider.retrieve(query);
  assert.deepEqual(sources.map(s => [s.title, s.content, s.metadata?.url]), [['A & B', 'Proof here.', 'https://source.example/']]);
});

test('Lite reads text and URL entities once, including formatted text and Unicode', async () => {
  const provider = new DuckDuckGoSearchProvider(async () => new Response(`
    <table><tr><td><a class="result-link" href="https://example.org/?a=1&amp;b=2">A &amp;lt; B</a></td></tr>
    <tr><td class="result-snippet">One <b>two</b> &amp;#65; &#x1F30D;</td></tr></table>
  `));
  const [source] = await provider.retrieve(query);
  assert.equal(source.title, 'A &lt; B');
  assert.equal(source.content, 'One two &#65; 🌍');
  assert.equal(source.metadata?.url, 'https://example.org/?a=1&b=2');
});

test('HTML results ignore non-visible elements and keep visible text in order', async () => {
  const provider = new DuckDuckGoSearchProvider(async url => String(url).includes('lite.')
    ? new Response('', { status: 202 })
    : new Response(`
      <a class="result__a" href="https://example.org/">First <em>result</em></a>
      <a class="result__snippet">Before <style>hidden</style><script>ignored</script> after</a>
    `));
  const [source] = await provider.retrieve(query);
  assert.equal(source.title, 'First result');
  assert.equal(source.content, 'Before after');
});

test('HTML endpoint respects result boundaries and challenges fail without evidence', async () => {
  const provider = new DuckDuckGoSearchProvider(async url => String(url).includes('lite.')
    ? new Response('', { status: 202 })
    : new Response(`
      <a class="result__a" href="https://missing.example/">Missing</a>
      <a class="result__a" href="https://next.example/">Next</a>
      <a class="result__snippet">A second source.</a>
    `));
  const sources = await provider.retrieve(query);
  assert.deepEqual(sources.map(s => s.metadata?.url), ['https://next.example/']);
  const blocked = new DuckDuckGoSearchProvider(async () => new Response('', { status: 429 }));
  await assert.rejects(blocked.retrieve(query), /no usable search evidence/);
});

test('progress reports bounded public fields and verified counts, never file contents or command output', () => {
  const edit = { oldText: 'one\ntwo', newText: 'one\nthree\nfour' };
  assert.deepEqual(projectProgress('t', 'coding_repo_apply_exact_edit', JSON.stringify({ path: 'src/demo.ts', edit })),
    { taskId: 't', stage: 'edit', file: 'demo.ts', added: 2, removed: 1 });
  assert.deepEqual(projectProgress('t', 'run_checks', { output: { passed: false, checks: [{ exitCode: 1, stderr: 'private' }] } }),
    { taskId: 't', stage: 'failed', count: 0, total: 1 });
  for (const path of ['../owner', '/private', '.env', 'abc.key', 'escape\nsequence']) {
    assert.equal(projectProgress('t', 'coding_repo_read_file', { path })?.file, undefined);
  }
  assert.deepEqual(projectProgress('t', 'coding_github_read_context', { body: 'private' }),
    { taskId: 't', stage: 'github-read' });
  assert.equal(projectProgress('t', 'unknown', {}), undefined);
});
