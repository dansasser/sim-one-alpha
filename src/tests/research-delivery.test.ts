import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defineTool, type ToolDefinition } from '@flue/runtime';
import { bindResearchRetrieval, createResearchTools } from '../engine/workers/researcher/research/research-tools.js';
import { createResearchStatePort, deriveResearchTaskId } from '../engine/workers/researcher/research/research-state.js';
import { researchScope, researchWorkspace } from '../engine/workers/researcher/research/research-paths.js';
import { createQaVerificationTools } from '../engine/qa/qa-tools.js';

async function call(tool: ToolDefinition, data: unknown) {
  const result = await tool.run({ data, toolCallId: 'test-call' } as never);
  if (!result || typeof result === 'string') throw new Error('Expected structured tool output.');
  return result.output as Record<string, unknown>;
}

function delivery() {
  const env = { GOROMBO_RUNTIME_ROOT: join(mkdtempSync(join(tmpdir(), 'research-review-')), '.gorombo') };
  const scopeId = 'delivery-one';
  const scope = researchScope(env, scopeId);
  const [qa] = createQaVerificationTools(env, scopeId);
  const [otherQa] = createQaVerificationTools(env, 'delivery-two');
  function task(label: string) {
    const taskId = deriveResearchTaskId(label, scope.workspaceRoot);
    const workspace = researchWorkspace(scope.workspaceRoot, taskId);
    const port = createResearchStatePort({ taskId, stateRoot: scope.stateRoot });
    const tools = createResearchTools({ port, workspace });
    const run = (name: string, data: unknown) => call(tools.find((t) => t.name === name)!, data);
    const fetch = async (url: string, content: string, evidenceType?: string) => {
      const response = JSON.stringify({ status: 'completed', evidenceType, sources: [{ url, content }] });
      const tool = bindResearchRetrieval(defineTool({ name: 'web_research', description: 'Fake provider', run: () => response }), port);
      assert.equal(await tool.run({} as never), response);
    };
    return { run, fetch, taskId, workspace, port };
  }
  return { task, qa, otherQa };
}

test('read inside this delivery’s verified download beyond the excerpt, even without a live cache', async () => {
  const { run, port } = delivery().task('long');
  const url = 'https://example.org/long';
  const passage = 'This source measures a period of 301 seconds.';
  const excerpt = 'Opening text.';
  const content = excerpt + ' section'.repeat(1300) + passage;
  const pageDigest = createHash('sha256').update(content).digest('hex');
  const pages = new Map<string, string>();
  const provider = defineTool({ name: 'web_research', description: 'Source', run: () => {
    pages.set(pageDigest, content);
    return JSON.stringify({ status: 'completed', sources: [{ url, content: excerpt, pageDigest, excerpted: true }] });
  } });
  const result = await bindResearchRetrieval(provider, port, undefined, pages).run({} as never);
  assert.ok(!String(result).includes(passage));
  pages.clear();
  const late = await run('read_research_page', { url, find: 'period' });
  assert.ok(JSON.stringify(late.windows).includes(passage));
  assert.ok((await run('web_cite', { url, claim: '301 seconds', passage })).citationId);
  await assert.rejects(run('read_research_page', { url: url + '/other' }), /no verified full page/);
  await assert.rejects(delivery().task('second').run('read_research_page', { url }), /no verified full page/);
});

test('model text cannot introduce or alter a source, concurrent retrievals remain citeable', async () => {
  const { run, fetch, port } = delivery().task('A');
  const url = 'https://example.com';
  const fake = { sources: [{ url, content: 'invented' }] };
  await assert.rejects(run('record_research_sources', fake), /does not match/);
  await Promise.all([fetch(url, 'real answer'), fetch(url + '/2', 'more')]);
  assert.equal((await port.read()).ledger.fetches.length, 2);
  await assert.rejects(run('record_research_sources', fake), /does not match/);
  await assert.rejects(run('web_cite', { url, claim: 'Answer', passage: 'invented' }), /passage not found/);
  const { citationId } = await run('web_cite', { url, claim: 'Answer', passage: 'real answer' });
  await assert.rejects(run('declare_claim', { text: 'Other claim', citationIds: [citationId] }), /exact claim/);
  assert.equal((await run('record_research_sources', { sources: [{ url }] })).count, 1);
});

test('two research tasks in one delivery settle separately, and QA cannot cross deliveries', async () => {
  const { task, qa, otherQa } = delivery();
  const first = task('A');
  const second = task('B');
  assert.notEqual(first.workspace, second.workspace);
  await Promise.all([first, second].map(async ({ run, fetch, taskId, workspace }, index) => {
    const text = 'The measured value is ' + index;
    const node = { id: 'verify', title: 'Check measurement', status: 'running' };
    const goal = 'What was measured?';
    await run('update_plan', { goal, revision: 0, nodes: [node] });
    const url = 'https://example.com/' + index;
    await fetch(url, text, index === 0 ? 'search-snippet' : undefined);
    const { citationId } = await run('web_cite', { url, claim: text, passage: text });
    await run('declare_claim', { text, citationIds: [citationId] });
    await run('write_report', {});
    await run('update_plan', { goal, revision: 1, nodes: [{ ...node, status: 'verified', evidence: text }] });
    await run('declare_claim', { text: 'Sample size is unknown', unsupported: true });
    await assert.rejects(run('mark_task_complete', { evidence: text }), /Regenerate/);
    await run('write_report', {});
    assert.equal((await run('mark_task_complete', { evidence: text })).taskId, taskId);
    assert.equal((await call(otherQa, { taskId })).verdict, 'inconclusive');
    const result = await call(qa, { taskId });
    assert.equal(result.verdict, 'pass');
    assert.ok(String(result.report).includes(text));
    assert.equal(String(result.report).includes('DuckDuckGo search snippets'), index === 0);
    assert.ok(String(result.report).includes('Unsupported: Sample size'));
    assert.equal(readFileSync(join(workspace, 'report.md'), 'utf8'), result.report);
    assert.match(readFileSync(join(workspace, 'qa', 'verdict.md'), 'utf8'), /pass/);
    assert.equal(JSON.parse(readFileSync(join(workspace, 'qa', 'verification-ledger.json'), 'utf8')).verdict.verdict, 'pass');
  }));
  assert.throws(() => researchWorkspace(first.workspace, '../other'), /Invalid research task/);
});
