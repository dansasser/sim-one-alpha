import type { FlueConversationMessage } from '@flue/react';

// Same connector scope as Ratatui. The gateway resolves ownership and the
// active Flue generation. An Ink client never addresses an agent instance.
const identity = {
  connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui',
};
const sessions = '/api/chat/sessions';
const events = '/api/chat/events';

type Row = Record<string, unknown>;
export interface InkSession {
  id: string;
  created: boolean;
  messages: FlueConversationMessage[];
  context?: string;
  notice?: string;
}

function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function sessionInfo(body: Row) {
  const { id, surface, created } = object(body.session);
  if (surface !== 'tui' || typeof id !== 'string' || !id.trim() || typeof created !== 'boolean') {
    throw new Error('Gateway did not return a TUI session.');
  }
  return { id, created };
}

function pathSegment(id: string): string {
  if (!id || id === '.' || id === '..') throw new Error('Invalid session selector.');
  return encodeURIComponent(id);
}

function message(submissionId: string, role: 'user' | 'assistant', text: string): FlueConversationMessage {
  return {
    id: role + ':' + submissionId, role, purpose: role, display: 'visible', submissionId,
    parts: [{ type: 'text', state: 'done', text }],
  };
}

function visible(row: Row): boolean {
  return (row.display === undefined || row.display === 'visible')
    && row.visibility !== 'internal' && !row.parentSession;
}

function hasAnswer(row: Row): row is Row & { text: string } {
  return visible(row) && (row.role === undefined || row.role === 'assistant')
    && (row.purpose === undefined || row.purpose === 'assistant')
    && typeof row.text === 'string' && Boolean(row.text.trim());
}

function publicMessages(page: Row, id: string): FlueConversationMessage[] {
  if (object(page.session).id !== id || !Array.isArray(page.exchanges)) {
    throw new Error('Gateway returned an invalid session transcript.');
  }
  // Only the projected prompt and completed root text belong in this fallback.
  // Do not render raw parts, activity previews, tool results or stream metadata.
  const messages = new Map<string, FlueConversationMessage>();
  for (const item of page.exchanges) {
    const exchange = object(item);
    const { submissionId } = exchange;
    if (typeof submissionId !== 'string' || !submissionId || !visible(exchange)) continue;
    const prompt = object(exchange.prompt);
    if (prompt.visibility === 'user' && visible(prompt) && typeof prompt.text === 'string' && prompt.text.trim()) {
      const user = message(submissionId, 'user', prompt.text);
      messages.set(user.id, user);
    }
    const reply = object(exchange.assistant);
    if (exchange.status === 'completed' && hasAnswer(reply)) {
      const assistant = message(submissionId, 'assistant', reply.text);
      messages.set(assistant.id, assistant);
    }
  }
  return [...messages.values()];
}

function contextUsage(value: unknown): string | undefined {
  const { available, source, usedTokens, capacityTokens } = object(value);
  if (available === true && source === 'session-budget'
      && typeof usedTokens === 'number' && Number.isSafeInteger(usedTokens) && usedTokens >= 0
      && typeof capacityTokens === 'number' && Number.isSafeInteger(capacityTokens) && capacityTokens > 0) {
    return usedTokens + '/' + capacityTokens + ' tokens';
  }
}

export async function openInkChat(base: string, selector?: string, transport = fetch) {
  const url = URL.parse(base);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected an HTTP gateway URL without credentials, query or fragment.');
  }
  const baseUrl = url.href.replace(/\/+$/, '');

  async function request(path: string, body?: Row, cancel?: AbortSignal) {
    const timeout = AbortSignal.timeout(path === events ? 240_000 : 10_000);
    const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
    // Direct loopback uses the gateway's native TUI exception. Never attach a
    // host secret to an explicitly supplied endpoint or follow a redirect.
    const response = await transport(baseUrl + path, {
      redirect: 'error', credentials: 'omit', signal,
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }).catch(() => { throw new Error('Gateway request interrupted. Check the session before retrying.'); });
    if (response.status !== 200 && !(response.status === 201 && body && path !== events)) {
      throw new Error('Gateway rejected the chat request (HTTP ' + response.status + ').');
    }
    const data = await response.json().catch(() => { throw new Error('Gateway sent an unreadable chat response.'); });
    return object(data);
  }

  async function load(info: Pick<InkSession, 'id' | 'created'>, signal?: AbortSignal): Promise<InkSession> {
    if (info.created) return { ...info, messages: [] };
    const params = new URLSearchParams({ ...identity, limit: '50' });
    const page = await request(sessions + '/' + pathSegment(info.id) + '/transcript?' + params, undefined, signal);
    return { ...info, messages: publicMessages(page, info.id) };
  }

  const path = selector === undefined ? sessions : sessions + '/' + pathSegment(selector.trim()) + '/resume';
  const info = sessionInfo(await request(path, identity));
  if (selector === undefined && !info.created) throw new Error('Gateway did not create a fresh session.');
  let session = await load(info);
  let pending: AbortController | undefined;

  async function submit(text: string, signal: AbortSignal): Promise<InkSession> {
    const body = await request(events, {
      ...identity, actorDisplayName: 'Local TUI', session: session.id, text,
    }, signal);
    const result = object(body.result);
    if (!visible(body) || !visible(result)) throw new Error('No public reply for this session.');
    const command = object(result.command);
    if (command.handled === true && text.startsWith('/')) {
      const name = text.split(/\s+/, 1)[0].slice(1).toLowerCase();
      if (command.name !== name) throw new Error('Gateway returned a different command.');
      if (!body.session) return { ...session, notice: 'Unknown command.' };
      const target = sessionInfo(body);
      const next = ['new', 'clear', 'resume'].includes(name) ? await load(target, signal) : session;
      if (target.id !== next.id) throw new Error('Gateway returned a different session.');
      return {
        ...next, notice: typeof result.text === 'string' ? result.text : undefined,
        context: name === 'compact' ? contextUsage(body.contextUsage) : next.context,
      };
    }

    // /api/chat/events awaits the admitted submission's read(). A receipt,
    // empty result or another session's reply is never a completed turn.
    const { submissionId } = body;
    if (sessionInfo(body).id !== session.id || typeof submissionId !== 'string' || !submissionId.trim()
        || (body.submission && object(body.submission).id !== submissionId)
        || session.messages.some(row => row.submissionId === submissionId) || !hasAnswer(result)) {
      throw new Error('No completed reply for this session. Check the session before retrying.');
    }
    return {
      id: session.id, created: session.created, context: contextUsage(body.contextUsage),
      messages: [...session.messages, message(submissionId, 'user', text), message(submissionId, 'assistant', result.text)],
    };
  }

  return {
    baseUrl,
    initial: session,
    send(value: string) {
      const text = value.trim();
      if (!text || pending) return;
      pending = new AbortController();
      return submit(text, pending.signal).then(next => {
        session = next;
        return next;
      }).finally(() => { pending = undefined; });
    },
    cancel() { pending?.abort(); },
  };
}

export type InkChat = Awaited<ReturnType<typeof openInkChat>>;
