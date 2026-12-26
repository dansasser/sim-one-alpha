import { createHash } from 'node:crypto';
import { createFlueClient } from '@flue/sdk';
import { agentConversationUrl, type FlueConversationSnapshot } from './flue-conversation.js';
import type { FlueConversationRequester } from './flue-conversation-loader.js';
import type { ChatTranscriptPage } from './session-transcript.js';

// Only server-defined labels cross the grant boundary. Tool arguments, nested
// answers, protocol bodies, raw reasoning and provider errors are never public.
const tools = new Map([
  ['github_account_status', 'Check GitHub login'], ['task', 'Worker task'], ['activate_skill', 'Load skill'], ['retrieve_context', 'Search knowledge'],
  ['update_plan', 'Plan'], ['web_search', 'Web search'], ['read_page', 'Read page'],
  ['coding_github_read_context', 'Read GitHub'], ['coding_github_list_prs', 'List pull requests'],
  ['coding_repo_discover', 'Inspect repository'], ['report_blocked', 'Report blocker'],
]);
const phases = new Map([
  ['github-read', 'Read GitHub context'], ['github-verify', 'Verify pull request'],
  ['github-issues', 'List issues'], ['github-prs', 'List pull requests'], ['account', 'Check GitHub login'],
  ['repository', 'Inspect repository'], ['approval', 'Request approval'],
  ['error', 'Tool failed'], ['rejected', 'Request rejected'], ['checking', 'Running checks'],
  ['passed', 'Checks passed'], ['failed', 'Checks failed'], ['command-failed', 'Command failed'],
  ['searching', 'Searching the web'], ['pages', 'Read pages'], ['openai-search', 'OpenAI search'],
  ['duckduckgo', 'DuckDuckGo search'], ['duckduckgo-topic', 'DuckDuckGo topic search'],
  ['files', 'List files'], ['read', 'Read files'], ['write', 'Write files'], ['edit', 'Edit files'],
  ['search', 'Search'], ['command', 'Run command'], ['plan', 'Plan'], ['checks', 'Run checks'],
  ['complete', 'Complete'], ['blocked', 'Blocked'], ['github', 'GitHub'], ['knowledge', 'Search knowledge'],
  ['doc-index', 'Search Doc Index'], ['page-read', 'Read page'], ['sources', 'Check sources'],
  ['citation', 'Check citations'], ['report', 'Prepare report'], ['evidence', 'Review evidence'], ['claim', 'Check claim'],
]);

// Always send a replacement window. An old cursor cannot select an instance,
// skip a changed generation or turn a history page into an observation checkpoint.
export function publicWindow(
  session: { id: string; title?: string; projectId: string },
  page: ChatTranscriptPage,
  snapshots: FlueConversationSnapshot[],
  generation: number,
) {
  const answers = new Set<string>();
  // The compaction signal can settle just before the database records the
  // rotation. Never expose that transient assistant message as a public reply.
  const internal = new Set(snapshots.flatMap(s => s.messages
    .filter(m => m.signal?.tagName === 'session_compaction').map(m => m.submissionId)));
  const settlements = new Map(snapshots.flatMap(s => s.settlements.map(item => [item.submissionId, item] as const)));
  const steps = new Map<string, string[]>();
  const previews = new Map<string, string>();
  const summaries = new Map<string, string>();
  const codingOutcomes = new Map<string, string>();
  const finalText = new Map<string, string>();
  for (const snapshot of snapshots) for (const message of snapshot.messages) {
    if (!message.submissionId || message.role !== 'assistant' || message.purpose !== 'assistant' || message.display !== 'visible') continue;
    // A single Flue message can include narration, a tool and a final response.
    // Flue can emit a second answer after verification. The last completed
    // text block owns the final reply. Deltas within it have already been folded.
    const boundary = message.parts.findLastIndex(part => part.type === 'dynamic-tool');
    // Only the latest visible root message can supply a provisional answer.
    // A new tool boundary replaces all earlier narration, including on replay.
    previews.delete(message.submissionId);
    const tail = message.parts.slice(boundary + 1);
    if (tail.some(p => p.type === 'text' && p.state === 'streaming')) {
      const preview = tail.findLast(p => p.type === 'text' && p.state === 'streaming');
      if (preview?.type === 'text') previews.set(message.submissionId, preview.text);
    }
    const reply = tail.findLast(part => part.type === 'text' && part.state === 'done' && part.text.trim());
    if (reply?.type === 'text') finalText.set(message.id, reply.text);
    for (const part of message.parts) {
      const submission = message.submissionId;
      const items = steps.get(submission) ?? [];
      const add = (label: string) => {
        items.push(label);
        if (items.length > 48) items.splice(0, items.length - 47, 'Earlier activity omitted');
        steps.set(submission, items);
      };
      if (part.type === 'dynamic-tool') {
        const label = tools.get(part.toolName) ?? 'Tool';
        const state = part.state === 'input-available' ? 'Running' :
          part.state === 'output-error' ? 'Failed' : 'Finished';
        add(label + ' · ' + state);
        continue;
      }
      if (part.type === 'data-protocol-status') {
        if (!items.includes('Session instructions loaded') && items.length < 48) {
          items.unshift('Session instructions loaded');
          steps.set(submission, items);
        }
        continue;
      }
      if (part.type === 'data-coding-disposition') {
        // This writer receives a public result from the worker's verification
        // path. Never substitute a model's account of an unsuccessful tool.
        const result = part.data as { status?: unknown; summary?: unknown } | null;
        if (result && typeof result.status === 'string' &&
            ['blocked', 'awaiting_approval', 'failed', 'cloned'].includes(result.status) &&
            typeof result.summary === 'string' && result.summary.trim()) {
          codingOutcomes.set(submission, result.summary.trim().slice(0, 2000));
        }
        continue;
      }
      if (part.type === 'data-reasoning-summary') {
        // Opt-in display contract for a provider summary. Never copy a reasoning part.
        const summary = part.data as { visibility?: unknown; text?: unknown } | null;
        if (summary?.visibility === 'public' && typeof summary.text === 'string' && summary.text.trim()) {
          summaries.set(message.submissionId, summary.text.trim().slice(0, 2000));
        }
        continue;
      }
      if (part.type !== 'data-coding-progress' && part.type !== 'data-research-progress'
          && part.type !== 'data-worker-verification') continue;
      const data = part.data as { steps?: unknown; worker?: unknown; verdict?: unknown } | null;
      if (!data) continue;
      if (part.type === 'data-worker-verification') {
        if ((data.worker === 'Coding' || data.worker === 'Research') &&
            (data.verdict === 'pass' || data.verdict === 'fail')) {
          add(data.worker + ' · verification ' + data.verdict);
        }
      } else if (Array.isArray(data.steps)) {
        const worker = part.type === 'data-coding-progress' ? 'Coding' : 'Research';
        for (const step of data.steps.slice(-48)) {
          const phase = typeof step?.stage === 'string' && phases.get(step.stage);
          if (phase) add(worker + ' · ' + phase);
        }
      }
    }
  }
  const exchanges = page.exchanges.filter(row =>
    !internal.has(row.submissionId) && (row.prompt?.visibility === 'user' || row.assistant)
  ).map(row => {
    const answer = row.assistant;
    // A completed text part can still be followed by a tool call. Only Flue's
    // settlement turns that part into a final answer on the shared surface.
    const settled = settlements.get(row.submissionId);
    const complete = settled?.outcome === 'completed';
    const failed = row.status === 'failed' || settled?.outcome === 'aborted' || settled?.outcome === 'failed';
    const verified = codingOutcomes.get(row.submissionId);
    const final = verified ?? (answer && finalText.get(answer.id));
    const answerId = answer?.id ?? (verified ? 'coding:' + row.submissionId : undefined);
    const empty = complete && row.prompt?.visibility === 'user' && !final?.trim();
    const show = complete && !failed && answerId && final && !answers.has(answerId);
    if (show) answers.add(answerId);
    return {
      id: row.id, status: empty || failed ? 'failed' : complete ? 'completed' : 'running',
      ...(row.prompt?.visibility === 'user' ? { startedAt: row.prompt.receivedAt } : {}),
      ...(!settled && !failed && row.prompt?.visibility === 'user' && (verified || previews.get(row.submissionId))
        ? { preview: verified ?? previews.get(row.submissionId) } : {}),
      ...(summaries.has(row.submissionId) ? { summary: summaries.get(row.submissionId) } : {}),
      ...(steps.has(row.submissionId) ? { progress: steps.get(row.submissionId) } : {}),
      ...(failed ? { reason: 'SIM-ONE could not finish this turn.' } : {}),
      ...(settled?.outcome === 'aborted' ? { reason: 'Turn stopped.' } : {}),
      ...(empty ? { reason: 'No answer was returned.' } : {}),
      ...(row.prompt?.visibility === 'user' ? { prompt: { id: row.prompt.id, text: row.prompt.text } } : {}),
      ...(show ? { assistant: { id: answerId, text: final } } : {}),
    };
  });
  const positions = snapshots.map(s => [s.conversationId, s.incarnation, s.offset]);
  const cursor = createHash('sha256').update(JSON.stringify([
    session, generation, page.stream.instanceId, positions, page.page, exchanges,
  ])).digest('base64url');
  return { session, generation, exchanges, page: page.page, cursor };
}

// Flue owns ordering, reconnect and duplicate chunk handling. Wake on changes,
// then re-project authoritative history including older generations. The bounded
// wait also covers local-only updates, an absent instance and generation rotation.
export async function waitForObservation(input: {
  request: FlueConversationRequester;
  headers: Headers;
  env: Record<string, unknown>;
  signal: AbortSignal;
  current: () => boolean;
  snapshot?: FlueConversationSnapshot;
}) {
  const { snapshot, signal } = input;
  if (signal.aborted || !input.current()) return;
  const observation = snapshot && createFlueClient({
    url: 'http://localhost' + agentConversationUrl(snapshot.conversationId),
    fetch: async (url, init) => {
      const req = new Request(url, init);
      const target = new URL(req.url);
      if (!input.current() || req.method !== 'GET' || target.pathname !== agentConversationUrl(snapshot.conversationId)) {
        throw new Error('Observation unavailable.');
      }
      input.headers.forEach((value, key) => req.headers.set(key, value));
      return input.request(target.pathname + target.search, { headers: req.headers, signal: req.signal }, input.env);
    },
  }).observe({ live: 'sse', signal });
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let release: () => void = () => {};
  try {
    await new Promise<void>(done => {
      release = done;
      signal.addEventListener('abort', release, { once: true });
      const deadline = Date.now() + (snapshot ? 2400 : 600);
      timer = setInterval(() => {
        // The caller revalidates again before sending any data. Limit grant
        // lookups while idle and fail closed if the store becomes unavailable.
        try {
          if (Date.now() >= deadline || !input.current()) done();
        } catch { done(); }
      }, 600);
      if (!observation) return;
      unsubscribe = observation.subscribe(() => {
        const state = observation.getSnapshot();
        if (state.phase === 'error' || state.phase === 'absent' ||
            (state.offset !== undefined && state.offset !== snapshot.offset)) done();
      });
    });
  } finally {
    clearInterval(timer);
    signal.removeEventListener('abort', release);
    unsubscribe?.();
    observation?.close();
  }
}
