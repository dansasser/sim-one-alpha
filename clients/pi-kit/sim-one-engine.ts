// Installed in Pi Kit's NestJS backend by the pinned desktop build.
// Only the backend sees the scoped grant. No model key or gateway owner secret.
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Observable } from 'rxjs';
import { EventType, type BaseEvent } from '@ag-ui/client';
import { REPLAY_RESET_EVENT, THREAD_HYDRATION_EVENT, THREAD_HYDRATION_HEADER } from '@pi-kit/protocol';
import type { AgentRunnerConnectRequest, AgentRunnerRunRequest, AgentRunnerStopRequest } from '@copilotkit/runtime/v2';
import type { ThreadRow } from '../../db/threads.repository';
import { loadConfig } from '../../app/config';
import { RunPolicyScope } from '../../pi/run-policy';
import { hydrateThread } from '../thread-hydration';

interface Binding {
  gateway: string;
  grant: string;
  cwd: string;
}
interface Session {
  id: string;
  title?: string;
}
interface Receipt {
  receipt: string;
  generation: number;
  state: string;
}
interface Row {
  status: string;
  startedAt?: string;
  progress?: string[];
  summary?: string;
  preview?: string;
  prompt?: { id: string; text: string };
  assistant?: { id: string; text: string };
  reason?: string;
}
interface History {
  cursor: string;
  exchanges: Row[];
  page: { before?: string };
}
interface Inventory {
  sessions: Session[];
  permissions: string[];
}

function route(id: string) {
  if (!/^[\w-]+$/.test(id)) throw Error('Invalid SIM-ONE ID.');
  return '/' + id;
}
function intent(id: string, run: string) {
  const chars = createHash('sha256')
    .update(JSON.stringify([id, run]))
    .digest('hex');
  return [
    chars.slice(0, 8),
    chars.slice(8, 12),
    '4' + chars.slice(13, 16),
    '8' + chars.slice(17, 20),
    chars.slice(20, 32),
  ].join('-');
}

export class SimOneEngine {
  readonly kind = 'sim-one';
  private readonly pending = new Map<string, { run: string; turn: Receipt }>();
  private readonly started = Date.now();
  private canSend = false;
  private readonly config = loadConfig();
  private readonly counts = new Map<string, number>();
  onListChange?: () => void;
  constructor(private readonly binding: Binding) {
    if (
      !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(binding.gateway) ||
      !/^simone_session_[\w-]{43}$/.test(binding.grant) ||
      !binding.cwd
    )
      throw Error('Invalid SIM-ONE binding.');
  }

  private async api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    RunPolicyScope.assertLocal(this.config);
    const r = await fetch(this.binding.gateway + '/api/shared/sessions' + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + this.binding.grant, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
    });
    if (r.status === 204 && path.includes('/observe?')) return undefined as T;
    if (!r.ok)
      throw Error(
        r.status === 409
          ? 'SIM-ONE session busy or changed.'
          : [401, 403, 404].includes(r.status)
            ? 'SIM-ONE access ended or unavailable.'
            : 'SIM-ONE request failed (' + r.status + ').',
      );
    return r.json() as Promise<T>;
  }

  async rows(cwd?: string): Promise<ThreadRow[]> {
    if (cwd && cwd !== this.binding.cwd) return [];
    const { sessions, permissions } = await this.api<Inventory>('');
    this.canSend = permissions.includes('send');
    const { model } = await this.api<{ model: string }>(route(sessions[0].id) + '/status');
    return sessions.map(({ id, title }, i) => ({
      id,
      cwd: this.binding.cwd,
      sessionCwd: this.binding.cwd,
      harness: { kind: 'sim-one', model },
      title: title || 'SIM-ONE · ' + id.slice(-8),
      createdAt: this.started - i,
      updatedAt: this.started - i,
      sessionPath: null,
      acpSessionId: null,
      preview: null,
      pinned: false,
      archived: false,
      origin: 'app',
      parentSessionPath: null,
      messageCount: this.counts.get(id) ?? 0,
      lastOpenedAt: null,
      logMtime: null,
      forkCount: 0,
      forkCountAt: null,
      leafId: null,
      leafMtime: null,
      seenAt: this.started,
      contextPct: null,
      contextAt: null,
      lastLine: null,
      lastLineAt: null,
      worktreePath: null,
      branch: null,
      baseBranch: null,
      baseCommit: null,
      baseSource: null,
    }));
  }

  async create(cwd: string, title?: string) {
    if (cwd !== this.binding.cwd) throw Error('Choose the bound SIM-ONE workspace.');
    const key = randomUUID();
    const { id } = await this.api<Session>('', { intent: key, title: title?.trim() || 'SIM-ONE · ' + key.slice(0, 8) });
    const row = (await this.rows()).find((row) => row.id === id);
    if (!row) throw Error('New session unavailable.');
    return row;
  }

  async rename(id: string, title: string) {
    return this.api<Session>(route(id) + '/rename', { title });
  }

  state(id: string) {
    return { dialogs: [], running: this.pending.has(id), harnessOptions: [], historyOnly: !this.canSend };
  }

  private async history(id: string, latest: History) {
    let page = latest;
    const rows = [...latest.exchanges];
    const seen = new Set<string>();
    while (page.page.before) {
      if (seen.has(page.page.before)) throw Error('SIM-ONE history cursor did not advance.');
      seen.add(page.page.before);
      page = await this.api<History>(
        route(id) + '/transcript?limit=100&before=' + encodeURIComponent(page.page.before),
      );
      rows.unshift(...page.exchanges);
    }
    return rows;
  }

  connect(request: AgentRunnerConnectRequest) {
    return this.stream(request);
  }

  run(request: AgentRunnerRunRequest) {
    return this.stream(request, request.input);
  }

  private stream(request: AgentRunnerConnectRequest | AgentRunnerRunRequest, input?: AgentRunnerRunRequest['input']) {
    const threadId = request.threadId;
    const runId = input?.runId || randomUUID();
    return new Observable<BaseEvent>((client) => {
      const emit = (event: BaseEvent & Record<string, unknown>) => client.next(event);
      const start = () => emit({ type: EventType.RUN_STARTED, threadId, runId });
      const abort = new AbortController();
      let hydrated = false;
      const snapshot = (rows: Row[]) => {
        const messages = rows.flatMap((row) => [
          ...(row.prompt ? [{ role: 'user', id: 'user-' + row.prompt.id, content: row.prompt.text }] : []),
          ...(row.prompt && (row.status === 'running' || row.progress?.length || row.summary)
            ? [
                {
                  role: 'reasoning',
                  id: 'sim-activity:' + (Date.parse(row.startedAt ?? '') || 0) + ':' + row.prompt.id,
                  content: [
                    row.status === 'running' ? 'Working' : row.status === 'failed' ? 'Stopped' : 'Activity',
                    ...(row.progress ?? []),
                    ...(row.summary ? ['Thinking summary · ' + row.summary] : []),
                  ].join('\n\n'),
                },
              ]
            : []),
          ...(row.assistant
            ? [{ role: 'assistant', id: 'answer-' + (row.prompt?.id ?? row.assistant.id), content: row.assistant.text }]
            : []),
          ...(row.status === 'failed' && row.prompt
            ? [{ role: 'assistant', id: 'error-' + row.prompt.id, content: row.reason || 'Turn failed.' }]
            : []),
        ]);
        if ((this.counts.get(threadId) ?? 0) !== messages.length) {
          this.counts.set(threadId, messages.length);
          this.onListChange?.();
        }
        const frame = { type: EventType.MESSAGES_SNAPSHOT, messages };
        if (!hydrated && !input && 'headers' in request && request.headers?.[THREAD_HYDRATION_HEADER] === '1') {
          hydrated = true;
          const value = hydrateThread([frame]);
          emit({
            type: EventType.CUSTOM,
            name: THREAD_HYDRATION_EVENT,
            value: { ...value, running: rows.at(-1)?.status === 'running' },
          });
        } else emit(frame);
      };

      // The existing bounded observer uses Flue SSE and rechecks the grant.
      // A cursor is disposable. A reconnect never resubmits the user's turn.
      const follow = async (receipt?: Receipt, receiptPath?: string) => {
        const url = route(threadId) + '/observe?limit=100';
        let latest = await this.api<History>(url, undefined, abort.signal);
        const previous = await this.history(threadId, latest);
        const earlier = previous.slice(0, previous.length - latest.exchanges.length);
        const rows = () => [...earlier, ...latest.exchanges];
        const target = () =>
          receipt ? latest.exchanges.find((row) => row.prompt?.id === receipt.receipt) : latest.exchanges.at(-1);
        let changed = true;
        let lastWindow = '';
        let block: { messageId: string; text: string } | undefined;
        const end = () => {
          if (block) emit({ type: EventType.TEXT_MESSAGE_END, messageId: block.messageId });
          block = undefined;
        };
        const render = (row: Row | undefined) => {
          // Use the Flue replacement window as the checkpoint. Only send the
          // suffix for append-only text. A tool boundary or revised block
          // replaces the provisional prose with the current canonical rows.
          const key = JSON.stringify(latest.exchanges, (k, v) => (k === 'preview' ? undefined : v));
          const preview = row?.status === 'running' && row.prompt ? (row.preview ?? '') : '';
          const messageId = 'answer-' + row?.prompt?.id;
          if (key !== lastWindow || (block && (messageId !== block.messageId || !preview.startsWith(block.text)))) {
            end();
            snapshot(rows());
            lastWindow = key;
          }
          if (!preview) return;
          if (!block) {
            block = { messageId, text: '' };
            emit({ type: EventType.TEXT_MESSAGE_START, messageId, role: 'assistant' });
          }
          const delta = preview.slice(block.text.length);
          if (delta) emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta });
          block.text = preview;
        };
        while (!client.closed) {
          const row = target();
          if (changed && (!receipt || row)) render(row);
          if (!receipt && (!row || row.status !== 'running')) return;
          if (receiptPath) {
            const status = await this.api<Receipt>(receiptPath, undefined, abort.signal);
            if (status.receipt !== receipt?.receipt) throw Error('SIM-ONE receipt changed.');
            if (!['reserved', 'running', 'stopping'].includes(status.state)) {
              latest = await this.api<History>(url, undefined, abort.signal);
              const final = target();
              end();
              if (final) snapshot(rows());
              if (status.state !== 'completed' || !final?.assistant?.text)
                throw Error(
                  final?.reason ?? (status.state === 'stopped' ? 'Turn stopped.' : 'SIM-ONE returned no final reply.'),
                );
              return;
            }
          }
          // Bound the rate when many deltas arrive together.
          await wait(70, undefined, { signal: abort.signal });
          const update = await this.api<History | undefined>(
            url + '&cursor=' + encodeURIComponent(latest.cursor),
            undefined,
            abort.signal,
          );
          changed = !!update;
          if (update) latest = update;
        }
      };

      void (async () => {
        if (!input) {
          emit({ type: EventType.CUSTOM, name: REPLAY_RESET_EVENT, value: { reset: true, running: false } });
          start();
          await follow();
        } else {
          start();
          const last = input.messages.at(-1);
          if (
            input.threadId !== threadId ||
            !input.runId ||
            last?.role !== 'user' ||
            typeof last.content !== 'string' ||
            !last.content.trim()
          )
            throw Error('SIM-ONE expects a text prompt.');
          const key = intent(threadId, runId);
          const base = route(threadId) + '/turns';
          const turn = await this.api<Receipt>(base, { intent: key, text: last.content }).catch(async (err) => {
            if (!(err instanceof TypeError || err?.name === 'TimeoutError')) throw err;
            return this.api<Receipt>(base + '/' + key);
          });
          if (!turn.receipt) throw Error('Missing SIM-ONE receipt.');
          this.pending.set(threadId, { run: runId, turn });
          try {
            await follow(turn, base + '/' + key);
          } finally {
            if (this.pending.get(threadId)?.run === runId) this.pending.delete(threadId);
          }
        }
        emit({ type: EventType.RUN_FINISHED, threadId, runId });
        client.complete();
      })().catch((err) => {
        if (client.closed) return;
        const message =
          err instanceof Error && /^(SIM-ONE |Turn |Missing SIM-ONE|No answer)/.test(err.message)
            ? err.message
            : 'SIM-ONE connection interrupted. Reopen the conversation to check the result.';
        emit({ type: EventType.RUN_ERROR, message });
        client.complete();
      });
      return () => abort.abort();
    });
  }

  async stop({ threadId, runId }: AgentRunnerStopRequest) {
    const active = this.pending.get(threadId);
    if (!active || (runId && runId !== active.run)) return false;
    const { receipt, generation } = active.turn;
    await this.api(route(threadId) + '/stop', { receipt, generation, confirm: true });
    return true;
  }
}

// An explicitly bound host never falls through to local Pi or ACP.
const path = process.env['SIM_ONE_DESKTOP_BINDING'];
if (path && process.env['PI_KIT_DESKTOP'] !== '1') throw Error('SIM-ONE requires the Pi Kit desktop host.');
export const simOne = path ? new SimOneEngine(JSON.parse(readFileSync(path, 'utf8'))) : undefined;
