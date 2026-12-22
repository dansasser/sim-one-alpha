import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The normal packaged gateway and Flue task sessions do the dispatch. Only the
// model replies are scripted. Observe worker tools and the parent's verdict.
export function createWorkerTrial(workspace) {
  let active;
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
    nodes: [{ ...node, status, ...(status === 'verified' ? { evidence: 'node verify.js exited zero' } : {}) }],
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
      if (previous === 0) return call('task', { agent: active, prompt: 'Check the fixture and report the outcome.' });
      return say('Handoff returned.');
    }
    if (worker === 'coding-worker') return steps[previous]?.() ?? say('Coding checks finished.');
    return previous === 0 ? call('report_blocked', { reason: 'No trusted sources available for this fixture.' })
      : say('Missing evidence.');
  }

  async function verify(baseUrl, secret) {
    writeFileSync(join(workspace, 'verify.js'), "console.log('worker-check-ok');\n");
    writeFileSync(join(workspace, 'agent-checks.json'), JSON.stringify({
      checks: [{ name: 'fixture', command: 'node verify.js' }],
    }));
    for (const name of ['coding-worker', 'researcher']) {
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
        assert.match(trace, /Coding checks and task graph verified/);
      } else {
        assert.match(trace, /inconclusive|Do not present this result as verified/);
      }
      console.log('Verified packaged delegation to ' + name);
    }
  }

  return { reply, verify };
}
