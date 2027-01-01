import { publicWindow, waitForObservation } from '../../engine/session/shared-observation.js';
import type { Handler, Hono, MiddlewareHandler } from 'hono';
import * as v from 'valibot';
import { goromboPersistenceRuntime } from '../../db.js';
import { apiSecretHeaderName, isLoopbackRequest, readApiSecret, requireApiSecret, runtimeEnvForRequest } from '../../api/middleware/api-secret.js';
import {
  ChatSessionAmbiguousError,
  ChatSessionNotFoundError,
  createFreshChatSession,
  listChatSessions,
  listOwnedChatSessions,
  resumeOwnedChatSession,
  SessionAccessDeniedError,
  type ChatSessionIdentity,
  type ChatSessionResolution,
} from '../../engine/session/session-routing.js';
import {
  decodeTranscriptCursor,
  loadSessionTranscriptPage,
  TranscriptCursorError,
} from '../../engine/session/session-transcript.js';
import {
  agentConversationUrl,
  type FlueConversationSnapshot,
} from '../../engine/session/flue-conversation.js';
import { loadFlueConversationSnapshot } from '../../engine/session/flue-conversation-loader.js';
import { PortableIndex } from '../../engine/rag/portable-index.js';

const NonEmptyStringSchema = v.pipe(v.string(), v.trim(), v.minLength(1));
const TuiSessionIdentitySchema = v.object({
  connector: v.literal('tui'),
  actorId: NonEmptyStringSchema,
  conversationId: NonEmptyStringSchema,
  threadId: v.optional(NonEmptyStringSchema),
});

export interface ChatSessionRouteOptions {
  loadTranscript?: typeof loadSessionTranscriptPage;
  loadConversationSnapshot?: (input: {
    instanceId: string;
    headers: Headers;
    env: Record<string, unknown>;
  }) => Promise<FlueConversationSnapshot | null>;
}

export function registerChatSessionRoutes(
  app: Hono,
  options: ChatSessionRouteOptions = {},
): void {
  registerSharedReads(app, options);
  app.post('/api/chat/sessions', requireApiSecret, async (c) => {
    const identity = await readIdentityPayload(c.req);
    if (!identity) {
      return c.json({ error: 'connector, actorId, and conversationId are required for TUI sessions.' }, 400);
    }

    return c.json(toLifecycleResponse(createFreshChatSession({ identity })), 201);
  });

  app.post('/api/chat/sessions/:sessionId/resume', requireApiSecret, async (c) => {
    const identity = await readIdentityPayload(c.req);
    if (!identity) {
      return c.json({ error: 'connector, actorId, and conversationId are required for TUI sessions.' }, 400);
    }

    const sessionId = c.req.param('sessionId').trim();
    if (!sessionId) {
      return c.json({ error: 'sessionId is required.' }, 400);
    }

    try {
      return c.json(toLifecycleResponse(resumeOwnedChatSession({ identity, sessionId })));
    } catch (error) {
      if (error instanceof SessionAccessDeniedError) {
        return c.json({ error: error.message }, 403);
      }
      if (error instanceof ChatSessionAmbiguousError) {
        return c.json({ error: error.message }, 409);
      }
      if (error instanceof ChatSessionNotFoundError) {
        return c.json(toLifecycleResponse(createFreshChatSession({ identity })), 201);
      }
      throw error;
    }
  });

  app.get('/api/chat/sessions', requireApiSecret, (c) => {
    const identityInput = {
      connector: c.req.query('connector'),
      actorId: c.req.query('actorId'),
      conversationId: c.req.query('conversationId'),
      threadId: c.req.query('threadId'),
    };
    const hasIdentityInput = Object.values(identityInput).some((value) => value !== undefined);
    if (!hasIdentityInput) {
      return c.json({
        sessions: listChatSessions(parseLegacyLimit(c.req.query('limit'))),
      });
    }

    const identityResult = v.safeParse(TuiSessionIdentitySchema, identityInput);
    if (!identityResult.success) {
      return c.json({ error: 'connector, actorId, and conversationId are required for TUI sessions.' }, 400);
    }

    const limit = parseLimit(c.req.query('limit'));
    if (limit === null) {
      return c.json({ error: 'limit must be an integer from 1 to 100.' }, 400);
    }

    return c.json({
      sessions: listOwnedChatSessions({
        identity: identityResult.output,
        limit,
      }),
    });
  });

  app.get('/api/chat/sessions/:sessionId/transcript', requireApiSecret, async (c) => {
    const identityResult = v.safeParse(TuiSessionIdentitySchema, {
      connector: c.req.query('connector'),
      actorId: c.req.query('actorId'),
      conversationId: c.req.query('conversationId'),
      threadId: c.req.query('threadId'),
    });
    if (!identityResult.success) {
      return c.json({ error: 'connector, actorId, and conversationId are required for TUI sessions.' }, 400);
    }

    const limit = parseLimit(c.req.query('limit'));
    if (limit === null) {
      return c.json({ error: 'limit must be an integer from 1 to 100.' }, 400);
    }
    const before = c.req.query('before');
    if (before) {
      try {
        decodeTranscriptCursor(before);
      } catch {
        return c.json({ error: 'before must be a valid transcript cursor.' }, 400);
      }
    }

    const requestedSessionId = c.req.param('sessionId').trim();
    if (!requestedSessionId) {
      return c.json({ error: 'sessionId is required.' }, 400);
    }

    try {
      const resolution = resumeOwnedChatSession({
        identity: identityResult.output,
        sessionId: requestedSessionId,
      });
      if (resolution.sessionId !== requestedSessionId) {
        return c.json({ error: `Session ${requestedSessionId} does not exist.` }, 404);
      }
      return c.json(await readTranscript(app, options, resolution.sessionId, resolution.session.displayName,
        limit, before, new Headers(c.req.raw.headers), runtimeEnvForRequest(c.env as Record<string, unknown> | undefined)));
    } catch (error) {
      if (error instanceof SessionAccessDeniedError) {
        return c.json({ error: error.message }, 403);
      }
      if (error instanceof ChatSessionNotFoundError
        || isErrorNamed(error, 'ChatSessionAmbiguousError')) {
        return c.json({ error: `Session ${requestedSessionId} does not exist.` }, 404);
      }
      if (error instanceof TranscriptCursorError) {
        return c.json({ error: 'before must be a valid transcript cursor.' }, 400);
      }
      console.error('[WARN] Transcript history unavailable:', errorName(error));
      return c.json({ error: 'Session history is not available.' }, 500);
    }
  });
}

async function readIdentityPayload(request: { json(): Promise<unknown> }): Promise<ChatSessionIdentity | null> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return null;
  }

  const result = v.safeParse(TuiSessionIdentitySchema, payload);
  return result.success ? result.output : null;
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined || value === '') {
    return 50;
  }
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return parsed >= 1 && parsed <= 100 ? parsed : null;
}

function parseLegacyLimit(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) ? Math.min(100, Math.max(1, parsed)) : 50;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

function isErrorNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

function toLifecycleResponse(resolution: ChatSessionResolution): {
  session: {
    id: string;
    surface: ChatSessionResolution['surface'];
    created: boolean;
    title?: string;
  };
  stream: {
    instanceId: string;
    url: string;
    nextOffset: '-1';
  };
} {
  const generation = goromboPersistenceRuntime.sessionDatabase.ensureRuntimeGeneration(
    resolution.sessionId,
  );
  return {
    session: {
      id: resolution.sessionId,
      surface: resolution.surface,
      created: resolution.created,
      ...(resolution.session.displayName ? { title: resolution.session.displayName } : {}),
    },
    stream: {
      instanceId: generation.instanceId,
      url: agentConversationUrl(generation.instanceId),
      nextOffset: '-1',
    },
  };
}

const GrantRequest = v.strictObject({
  restoreDesktopChildren: v.optional(v.boolean()),
  label: v.pipe(NonEmptyStringSchema, v.maxLength(80)),
  revision: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  permissions: v.optional(v.pipe(v.array(v.picklist(['send', 'create', 'decide', 'stop', 'rename'])), v.maxLength(5))),
  ttlSeconds: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(86400)),
});
const SearchRequest = v.strictObject({ query: v.pipe(NonEmptyStringSchema, v.maxLength(1000)) });

function registerSharedReads(app: Hono, options: ChatSessionRouteOptions) {
  const db = goromboPersistenceRuntime.sessionDatabase;
  const grants = db.grants;
  const owner = '/api/chat/sessions/:sessionId/grants';
  const shared = '/api/shared/sessions';
  const project = (env: Record<string, unknown>) =>
    typeof env.GOROMBO_CODING_PROJECT_ID === 'string' && env.GOROMBO_CODING_PROJECT_ID || 'default';

  // The owner operation lives on the trusted host. A local connection alone is insufficient.
  const hostOnly: MiddlewareHandler = async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const secret = readApiSecret(c.env);
    if (!secret || !isLoopbackRequest(c) || c.req.header('origin') || c.req.header('authorization')
        || c.req.header(apiSecretHeaderName) !== secret) return c.json({ error: 'Unauthorized' }, 401);
    await next();
  };
  app.get(owner, hostOnly, (c) => {
    const id = c.req.param('sessionId');
    const scope = grants.preview(id, project(runtimeEnvForRequest(c.env as Record<string, unknown> | undefined)));
    if (!scope) return c.json({ error: 'Session not eligible for sharing.' }, 404);
    return c.json({
      scope, grants: grants.list(id),
      access: ['transcript:read', 'collection:search'],
      notice: 'The original Doc Index collection can span multiple sessions. Only this transcript is shared.',
    });
  });
  app.post(owner, hostOnly, async (c) => {
    const parsed = v.safeParse(GrantRequest, await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Expected a label, scope revision and lifetime in seconds.' }, 400);
    const { revision, label, ttlSeconds } = parsed.output;
    const issued = grants.issue(c.req.param('sessionId'), project(runtimeEnvForRequest(c.env as Record<string, unknown> | undefined)),
      revision, label, ttlSeconds, parsed.output.permissions, parsed.output.restoreDesktopChildren);
    if (!issued) return c.json({ error: 'Review the current session scope before sharing.' }, 409);
    return c.json(issued, 201);
  });
  app.delete('/api/chat/sessions/:sessionId/grants/:grantId', hostOnly, (c) => {
    grants.revoke(c.req.param('sessionId'), c.req.param('grantId'));
    return c.body(null, 204);
  });

  // Resolve capability on every request. Never trust a caller's identity or pass the grant to Flue.
  const read = (mode: 'list' | 'resume' | 'transcript' | 'observe' | 'search'): Handler => async (c) => {
    c.header('Cache-Control', 'no-store');
    const env = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
    const token = c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
    const secret = readApiSecret(c.env);
    if (!token || !secret || c.req.header(apiSecretHeaderName)) return c.json({ error: 'Unauthorized' }, 401);
    const id = c.req.param('sessionId');
    const resolve = () => grants.authorize(token, project(env), id);
    const hidden = () => c.json({ error: 'Session unavailable.' }, 404);
    const scope = resolve();
    if (!scope) return hidden();
    const queryKeys = Object.keys(c.req.query());
    if (queryKeys.some(key => mode === 'observe'
        ? key !== 'limit' && key !== 'cursor'
        : mode !== 'transcript' || (key !== 'limit' && key !== 'before'))) {
      return c.json({ error: 'Unsupported request parameters.' }, 400);
    }
    const session = { id: scope.sessionId, title: scope.title, titleRevision: scope.titleRevision, projectId: scope.projectId };
    if (mode === 'list') {
      const sessions = grants.children(scope).flatMap(child => {
        const allowed = grants.resolve(token, project(env), child);
        return allowed ? [{ id: child, title: allowed.title, titleRevision: allowed.titleRevision, projectId: allowed.projectId }] : [];
      });
      return c.json({ sessions: [session, ...sessions], permissions: scope.permissions });
    }
    if (mode === 'resume') return c.json({ session });
    try {
      if (mode === 'search') {
        const parsed = v.safeParse(SearchRequest, await c.req.json().catch(() => null));
        if (!parsed.success) return c.json({ error: 'Expected a search query.' }, 400);
        if (!resolve()) return hidden();
        const result = await new PortableIndex(env, scope.collection).search(parsed.output.query);
        if (!resolve()) return hidden();
        return c.json({ hits: result.hits.map(({ id, title, passage, relevance, provenance }) => ({
          id, title, passage, relevance, stale: provenance.stale,
          sources: Array.isArray(provenance.sources) ? provenance.sources.map(({ url, retrievedAt }) =>
            ({ url, retrievedAt })) : [],
        })) });
      }
      const limit = parseLimit(c.req.query('limit'));
      if (limit === null) return c.json({ error: 'Invalid limit.' }, 400);
      const before = c.req.query('before');
      const cursor = c.req.query('cursor');
      if (cursor !== undefined && !/^[a-zA-Z0-9_-]{43}$/.test(cursor)) {
        return c.json({ error: 'Invalid observation cursor.' }, 400);
      }
      const headers = new Headers({ [apiSecretHeaderName]: secret });
      const snapshot = async () => {
        const { page, generations, snapshots } = await transcriptState(
          app, options, scope.sessionId, scope.title, limit, before, headers, env,
        );
        const active = generations.at(-1);
        if (db.listRuntimeGenerations(scope.sessionId).at(-1)?.instanceId !== active?.instanceId) {
          throw new Error('Generation changed during read.');
        }
        return {
          value: publicWindow(session, page, snapshots, active?.generation ?? 0),
          instanceId: active?.instanceId,
          active: snapshots.find(s => s.conversationId === active?.instanceId),
        };
      };
      let state = await snapshot();
      if (!resolve()) return hidden();
      if (cursor === state.value.cursor) {
        await waitForObservation({
          request: (path, init, bindings) => app.request(path, init, bindings),
          signal: c.req.raw.signal, headers, env,
          ...(state.active ? { snapshot: state.active } : {}),
          current: () => !!resolve() &&
            db.listRuntimeGenerations(scope.sessionId).at(-1)?.instanceId === state.instanceId,
        });
        if (!resolve()) return hidden();
        state = await snapshot();
        if (!resolve()) return hidden();
        if (cursor === state.value.cursor) return c.body(null, 204);
      }
      if (before) {
        const { cursor: _cursor, ...history } = state.value;
        return c.json(history);
      }
      return c.json(state.value);
    } catch (error) {
      if (!resolve()) return hidden();
      if (error instanceof TranscriptCursorError) return c.json({ error: 'Invalid cursor.' }, 400);
      return c.json({ error: 'Session data temporarily unavailable.' }, 503);
    }
  };
  app.get(shared, read('list'));
  app.get(shared + '/:sessionId', read('resume'));
  app.get(shared + '/:sessionId/transcript', read('transcript'));
  app.get(shared + '/:sessionId/observe', read('observe'));
  app.post(shared + '/:sessionId/knowledge/search', read('search'));
}

async function readTranscript(...args: Parameters<typeof transcriptState>) {
  return (await transcriptState(...args)).page;
}

async function transcriptState(
  app: Hono, options: ChatSessionRouteOptions, id: string, title: string | undefined,
  limit: number, before: string | undefined, headers: Headers, env: Record<string, unknown>,
) {
  const sessionDatabase = goromboPersistenceRuntime.sessionDatabase;
  const generations = sessionDatabase.listRuntimeGenerations(id);
  const loadSnapshot = options.loadConversationSnapshot ?? ((input) => loadFlueConversationSnapshot(
    (path, init, bindings) => app.request(path, init, bindings), input,
  ));
  const snapshots = (await Promise.all(generations.map(async ({ instanceId }) => {
    const snapshot = await loadSnapshot({ instanceId, headers, env });
    // Flue returns its internal conversation ID. The transcript projector indexes by the
    // host-selected instance URL, which is bound to this session's saved generation.
    return snapshot && { ...snapshot, conversationId: instanceId };
  }))).filter((snapshot): snapshot is FlueConversationSnapshot => snapshot !== null);
  const page = await (options.loadTranscript ?? loadSessionTranscriptPage)({
    session: { id, ...(title ? { title } : {}) }, sessionDatabase, snapshots, generations, limit,
    ...(before ? { before } : {}),
  });
  return { page, generations, snapshots };
}
