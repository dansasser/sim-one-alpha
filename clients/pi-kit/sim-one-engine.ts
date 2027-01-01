// Installed in Pi Kit's NestJS backend by the pinned desktop build.
// Only the backend sees the scoped grant. No provider credentials or gateway owner secret.
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Observable } from 'rxjs';
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { EventType, type BaseEvent } from '@ag-ui/client';
import { interruptFinished, type PendingDialog } from '@pi-kit/pi-adapter';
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
  ownerDecisions?: boolean;
}
interface Session {
  id: string;
  title?: string;
  titleRevision?: number;
}
interface Receipt {
  receipt: string;
  generation: number;
  state: string;
  model?: string; // Admission label only. A different card can answer.
}
interface Action {
  id: string;
  source: string;
  project: string;
  revision: string;
  type: string;
  status: string;
  summary: string;
  target?: string;
  remote?: string;
  branch?: string;
  risk: string;
  expires?: string;
  canResume: boolean;
  continuation?: { state: string; receipt?: string; generation?: number; execution?: string };
}
interface OwnerStatus {
  permissions: string[];
  actions: Action[];
}
interface Review {
  action: Action;
  dialog: PendingDialog;
}

// Pi Kit's select block focuses the first option. Approval always requires
// choosing the second option. Esc/Cancel is an explicit negative decision.
function reviewDialog(session: string, action: Action): PendingDialog {
  const plain = (value: string) => value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ');
  return {
    id: 'sim-one:' + randomUUID(),
    request: {
      method: 'select',
      agent: 'SIM-ONE Alpha',
      ...(action.expires && { expiresAt: Date.parse(action.expires) }),
      title: action.canResume ? 'Allow this repository clone and continue?' : 'Record a decision for this action?',
      options: ['Deny', action.canResume ? 'Allow once and continue' : 'Record approval only'],
      message: [
        plain(action.summary),
        'Action · ' + plain(action.type),
        ...(action.remote ? ['Source · ' + plain(action.remote), 'Branch · ' + plain(action.branch || 'default')] : []),
        'Target · ' + plain(action.target || 'See action description'),
        'Risk · ' + plain(action.risk),
        action.canResume
          ? 'This allows only the reviewed clone. Additional actions need their own permission.'
          : 'This decision will not restart the task. Automatic continuation is unavailable for this action.',
        'Expires · ' + plain(action.expires || 'No expiry specified'),
        'Project · ' + plain(action.project),
        'Session · ' + session,
        'Original turn · ' + plain(action.source),
        'Revision · ' + action.revision,
      ].join('\n'),
    },
  };
}

function decisionNotice(action: Action) {
  switch (action.status) {
    case 'denied': return 'Request denied. The blocked action did not run.';
    case 'cancelled': return 'Request cancelled. The blocked action did not run.';
    case 'expired': return 'Request expired. A fresh review is required.';
    case 'stale': return 'The original turn changed. This request can no longer be approved.';
    case 'approved': break;
    default: return;
  }
  const next = action.continuation;
  if (!next) return 'Approval recorded. No automatic continuation was requested.';
  if (next.execution === 'cloned') return 'The Coding Worker confirmed the repository clone.';
  if (next.execution === 'failed') return 'The Coding Worker reported that the clone failed.';
  switch (next.state) {
    case 'waiting': return 'Approved. Waiting for the original turn to finish.';
    case 'revoked': return 'Access ended before the approved action could start.';
    case 'expired': return 'Approval expired before the action could start.';
    case 'stale': return 'The action or session changed. Continuation was blocked.';
    case 'cancelled': return 'The original turn was interrupted. Continuation was cancelled.';
    case 'reserved':
    case 'running': return 'Approved. Continuing the original task.';
    case 'stopping':
    case 'stopped': return 'Continuation stopped. Earlier changes may still be present.';
    default: return 'The clone is unconfirmed. Check the workspace before trying again.';
  }
}
interface Row {
  status: string;
  startedAt?: string;
  progress?: string[];
  summary?: string;
  preview?: string;
  prompt?: { id: string; text: string; continuation?: boolean };
  assistant?: { id: string; text: string; model?: string };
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
  private readonly pending = new Map<string, { run: string; turn: Receipt; stopping?: boolean }>();
  private readonly reviews = new Map<string, Review>();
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
    const timeout = AbortSignal.timeout(30000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await this.request<T>(path, body, deadline);
    } catch (error) {
      // A pooled socket can close between polls. Never replay a write or extend its deadline.
      if (body !== undefined || deadline.aborted || !(error instanceof TypeError)) throw error;
      const code = (error.cause as { code?: string } | undefined)?.code;
      if (code !== 'ECONNRESET' && code !== 'UND_ERR_SOCKET') throw error;
      await wait(100, undefined, { signal: deadline });
      return this.request<T>(path, body, deadline);
    }
  }

  private async request<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
    RunPolicyScope.assertLocal(this.config);
    const r = await fetch(this.binding.gateway + '/api/shared/sessions' + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + this.binding.grant, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (r.status === 204 && path.includes('/observe?')) return undefined as T;
    if (r.status === 409 && path.endsWith('/stop')) return false as T;
    const accessEnded = [401, 403, 404].includes(r.status);
    if (accessEnded) {
      this.canSend = false;
      this.reviews.clear();
    }
    const Failure = accessEnded ? ForbiddenException : r.status === 409 ? ConflictException : BadGatewayException;
    if (!r.ok)
      throw new Failure(
        r.status === 409
          ? 'SIM-ONE session busy or changed.'
          : accessEnded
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
    return sessions.map(({ id, title, titleRevision }, i) => ({
      id,
      cwd: this.binding.cwd,
      sessionCwd: this.binding.cwd,
      // Composer configuration is gateway-wide. Each reply carries its own recorded model.
      harness: { kind: 'sim-one', model, titleRevision },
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
    if (cwd !== this.binding.cwd)
      throw new BadRequestException('Open the SIM-ONE project in the sidebar and start the chat there.');
    const key = randomUUID();
    const { id } = await this.api<Session>('', { intent: key, title: title?.trim() || 'SIM-ONE · ' + key.slice(0, 8) });
    const row = (await this.rows()).find((row) => row.id === id);
    if (!row) throw Error('New session unavailable.');
    return row;
  }

  async rename(id: string, title: string, titleRevision: number) {
    if (!Number.isSafeInteger(titleRevision) || titleRevision < 0)
      throw new ConflictException('Refresh the session before renaming it.');
    return this.api<Session>(route(id) + '/rename', { title, titleRevision });
  }

  state(id: string) {
    const review = this.reviews.get(id);
    return { dialogs: review ? [review.dialog] : [], running: this.pending.has(id), harnessOptions: [], historyOnly: !this.canSend };
  }

  private async ownerActions(id: string, signal: AbortSignal) {
    if (this.binding.ownerDecisions !== true) return [];
    const view = await this.api<OwnerStatus>(route(id) + '/status', undefined, signal);
    return view.permissions.includes('decide') ? view.actions : [];
  }

  private present(id: string, actions: Action[]) {
    const action = actions.find((item) => item.status === 'pending');
    const prior = this.reviews.get(id);
    if (prior && prior.action.revision === action?.revision && prior.action.canResume === action.canResume)
      return prior.dialog;
    const dialog = action ? reviewDialog(id, action) : undefined;
    if (action && dialog) this.reviews.set(id, { action, dialog });
    else this.reviews.delete(id);
    if (dialog || prior) this.onListChange?.();
    return dialog;
  }

  private async decide(id: string, input: AgentRunnerRunRequest['input'], signal: AbortSignal) {
    const review = this.reviews.get(id);
    const answer = input.resume?.[0];
    if (this.binding.ownerDecisions !== true || !review || input.threadId !== id || !input.runId ||
        input.resume?.length !== 1 || answer?.interruptId !== review.dialog.id)
      throw Error('SIM-ONE review changed. Reopen the conversation.');
    const cancelled = answer.status === 'cancelled';
    const value = (answer.payload as { value?: unknown } | undefined)?.value;
    const options = review.dialog.request.options!;
    if (!cancelled && (answer.status !== 'resolved' || (value !== options[0] && value !== options[1])))
      throw Error('SIM-ONE requires an explicit decision.');
    const { action } = review;
    const approved = !cancelled && value === options[1];
    const key = intent(id, review.dialog.id);
    // Consume the opaque, per-thread prompt before the first await. Never
    // translate a retried resume or an old chat message into a fresh send.
    this.reviews.delete(id);
    this.onListChange?.();
    // Pi Kit dismisses a timed-out dialog. Refresh the read-only status
    // instead of recording a decision on behalf of the absent owner.
    if (action.expires && Date.parse(action.expires) <= Date.now()) return { key, action };
    await this.api(route(id) + '/decision', {
      request: action.id, revision: action.revision, approved, intent: key,
      ...(cancelled && { cancelled: true }), ...(approved && action.canResume && { resume: true }),
    }, signal);
    return { key, action };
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
      let actions: Action[] = [];
      let rendered: Row[] | undefined;
      const snapshot = (rows: Row[]) => {
        rendered = rows;
        const messages = rows.flatMap((row) => [
          ...(row.prompt && !row.prompt.continuation ? [{ role: 'user', id: 'user-' + row.prompt.id, content: row.prompt.text }] : []),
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
            ? [{
                role: 'assistant',
                id: 'answer-' + (row.prompt?.id ?? row.assistant.id),
                content: row.assistant.text,
                ...(typeof row.assistant.model === 'string' && row.assistant.model.trim() && {
                  metadata: { simOneModel: row.assistant.model },
                }),
              }]
            : []),
          ...(row.status === 'failed' && row.prompt
            ? [{ role: 'assistant', id: 'error-' + row.prompt.id, content: row.reason || 'Turn failed.' }]
            : []),
          ...actions.flatMap((action) => {
            if (action.source !== row.prompt?.id) return [];
            const notice = decisionNotice(action);
            return notice ? [{ role: 'assistant', id: 'decision-' + action.revision, content: 'SIM-ONE · ' + notice }] : [];
          }),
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

      const track = async (turn: Receipt, key: string) => {
        this.pending.set(threadId, { run: runId, turn });
        try {
          await follow(turn, route(threadId) + '/turns/' + key);
        } finally {
          if (this.pending.get(threadId)?.run === runId) this.pending.delete(threadId);
        }
      };

      void (async () => {
        if (!input) {
          emit({ type: EventType.CUSTOM, name: REPLAY_RESET_EVENT, value: { reset: true, running: false } });
          start();
          await follow();
        } else if (input.resume?.length) {
          start();
          const { key, action } = await this.decide(threadId, input, abort.signal);
          const continuation = async () => {
            actions = await this.ownerActions(threadId, abort.signal);
            return actions.find((item) => item.id === action.id && item.revision === action.revision)?.continuation;
          };
          let next = await continuation();
          // The original turn can finish just after the approval is saved.
          // Observe the existing intent only. Never post it a second time.
          while (next?.state === 'waiting') {
            await wait(400, undefined, { signal: abort.signal });
            next = await continuation();
          }
          if (next?.receipt && next.generation !== undefined && ['reserved', 'running'].includes(next.state))
            await track({ receipt: next.receipt, generation: next.generation, state: next.state }, key);
          else await follow();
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
          await track(turn, key);
        }
        actions = await this.ownerActions(threadId, abort.signal);
        if (rendered && actions.some((action) => decisionNotice(action))) snapshot(rendered);
        const dialog = this.present(threadId, actions);
        if (dialog) client.next(interruptFinished(threadId, runId, [dialog]));
        else emit({ type: EventType.RUN_FINISHED, threadId, runId });
        client.complete();
      })().catch((err) => {
        if (client.closed) return;
        this.present(threadId, []);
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
    if (!active || active.stopping || (runId && runId !== active.run)) return false;
    const { receipt, generation } = active.turn;
    active.stopping = true;
    try {
      const result = await this.api<false | { state: string }>(route(threadId) + '/stop', { receipt, generation, confirm: true });
      return !!result && result.state === 'stopping';
    } catch (error) {
      active.stopping = false;
      throw error;
    }
  }
}

// An explicitly bound host never falls through to local Pi or ACP.
const path = process.env['SIM_ONE_DESKTOP_BINDING'];
if (path && process.env['PI_KIT_DESKTOP'] !== '1') throw Error('SIM-ONE requires the Pi Kit desktop host.');
export const simOne = path ? new SimOneEngine(JSON.parse(readFileSync(path, 'utf8'))) : undefined;
