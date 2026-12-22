import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The normal packaged gateway and Flue task sessions do the dispatch. Only the
// model replies are scripted. Observe worker tools and the parent's verdict.
export function createWorkerTrial(workspace) {
  let active;
  let stale = false;
  let sourced = false;
  let eventId;
  let verdict;
  const source = {
    title: 'Trial measurement', url: 'https://example.com/measurement',
    content: 'The measured value is 42 units.',
  };
  const transcript = [];
  const call = (name, data) => ({
    role: 'assistant',
    tool_calls: [{ index: 0, id: 'call_' + transcript.length, type: 'function',
      function: { name, arguments: JSON.stringify(data) } }],
  });
  const say = content => ({ role: 'assistant', content });
  const node = { id: 'check', title: 'Check the fixture', dependsOn: [] };
  const plan = (revision, status) => call('update_plan', {
    goal: 'Check the fixture', revision,
    nodes: [{ ...node, status, ...(status === 'verified' ? { evidence: sourced ? source.content : 'node verify.js exited zero' } : {}) }],
  });
  const steps = [
    () => plan(0, 'running'),
    () => call('run_checks', {}),
    () => plan(1, 'verified'),
    () => call('mark_task_complete', { evidence: 'Confirmed that node verify.js exited zero.' }),
  ];
  function reply(body) {
    if (!active) return;
    const tools = body.tools?.map(t => t.function.name) ?? [];
    const worker = tools.includes('run_checks') ? 'coding-worker'
      : tools.includes('web_cite') ? 'researcher' : 'parent';
    const previous = transcript.filter(row => row.worker === worker).length;
    transcript.push({ worker, last: JSON.stringify(body.messages.at(-1)).slice(-500) });
    if (worker === 'parent') {
      if (previous === 0) {
        assert.ok(!tools.includes('load_protocols'));
        assert.match(JSON.stringify(body.messages.at(-1)), /protocolBundle/);
        eventId = JSON.stringify(body.messages.at(-1)).match(/tui:[a-z0-9]+:[a-z0-9]+/i)?.[0];
        return call('task', { agent: active, prompt: 'Check the fixture and report the outcome. Event ' + eventId });
      }
      if (sourced && previous === 1) {
        const taskId = JSON.stringify(body.messages.at(-1)).match(/research-[0-9a-f]{16}/)?.[0];
        return call('qa_verify_research_result', { taskId });
      }
      if (sourced && previous === 2) verdict = JSON.parse(body.messages.at(-1).content);
      if (stale && previous === 1) writeFileSync(join(workspace, 'changed.js'), '// changed after verification');
      return say('Handoff returned.');
    }
    if (worker === 'coding-worker') {
      assert.ok(!tools.includes('coding_progress_emit'));
      assert.ok(!tools.includes('coding_task_create_checklist'));
      return steps[previous]?.() ?? say('Coding checks finished.');
    }
    if (sourced) {
      const last = body.messages.at(-1).content;
      switch (previous) {
        case 0: return plan(0, 'running');
        case 1: return call('web_research', { eventId, text: 'Trial measurement', depth: 'basic', minSources: 1, maxQueries: 1, maxFetches: 1 });
        case 2: return call('web_cite', { url: source.url, claim: source.content, passage: source.content });
        case 3: return call('declare_claim', { text: source.content, citationIds: [JSON.parse(last).citationId] });
        case 4: return call('write_report', {});
        case 5: return plan(1, 'verified');
        case 6: return call('mark_task_complete', { evidence: 'One verified citation supports the measured value.' });
        default: return say('Research result ' + JSON.parse(last).taskId);
      }
    }
    return previous === 0 ? call('report_blocked', { reason: 'No trusted sources available for this fixture.' })
      : say('Missing evidence.');
  }

  async function verify(baseUrl, secret) {
    writeFileSync(join(workspace, 'verify.js'), "console.log('worker-check-ok');\n");
    writeFileSync(join(workspace, 'agent-checks.json'), JSON.stringify({
      checks: [{ name: 'fixture', command: 'node verify.js' }],
    }));
    for (const scenario of ['coding-worker', 'stale', 'researcher', 'sourced']) {
      stale = scenario === 'stale';
      sourced = scenario === 'sourced';
      const name = stale ? 'coding-worker' : sourced ? 'researcher' : scenario;
      active = name;
      transcript.length = 0;
      const response = await fetch(baseUrl + '/api/chat/events', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-secret': secret },
        body: JSON.stringify({ text: 'Please delegate the fixture to ' + name, connector: 'tui',
          actorId: 'worker-trial', conversationId: name + '-' + Date.now() }),
        signal: AbortSignal.timeout(60000),
      });
      const result = await response.text();
      active = undefined;
      assert.equal(response.status, 200, result.slice(0, 600));
      const trace = JSON.stringify(transcript);
      assert.ok(transcript.some(row => row.worker === name), trace);
      if (name === 'coding-worker') {
        assert.match(trace, /worker-check-ok/);
        const reply = JSON.parse(result).result;
        const records = reply.metadata.simOne.codingVerification;
        const checkpoints = reply.data['coding-progress'].at(-1).steps;
        assert.deepEqual(checkpoints.map(p => p.stage), ['plan', 'checking', 'passed', 'plan', 'complete']);
        assert.ok(checkpoints.every(p => p.taskId === records[0].taskId));
        assert.equal(reply.data['protocol-status'].length, 1);
        assert.equal(records?.length, 1, trace);
        assert.equal(records[0].verified, !stale);
        if (stale) {
          assert.match(trace, /No current verified coding result/);
        } else {
          assert.equal(reply.text, 'Handoff returned.');
        }
      } else if (sourced) {
        assert.deepEqual(JSON.parse(result).result.data['worker-verification'].at(-1), { worker: 'Research', verdict: 'pass' });
        assert.equal(verdict?.verdict, 'pass', trace);
        assert.ok(verdict.report.includes(source.content));
        assert.ok(verdict.report.includes(source.url));
      } else {
        assert.match(trace, /inconclusive|Do not present this result as verified/);
      }
      console.log('Verified packaged delegation to ' + name + ' (' + scenario + ')');
    }
  }

  return { reply, verify, source };
}
