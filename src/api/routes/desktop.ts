import type { Hono, Context } from 'hono';
import { init } from '@flue/runtime';
import * as v from 'valibot';
import { goromboPersistenceRuntime } from '../../db.js';
import { configureRuntimeModels } from '../../core/models/index.js';
import type { NormalizedMessageEvent } from '../../core/types/index.js';
import { fingerprint, type Turn } from '../../engine/session/turns.js';
import { actionView, canContinue, currentSource, finishInterruptedClone, reconcileApproval, revisionOf } from '../../engine/session/approval-continuations.js';
import { reconcileCloneCheckpoint } from '../../engine/workers/coding-worker/session/approval-checkpoint.js';
import { reconcileStoppedWorkers } from '../../engine/workers/coding-worker/session/stopped-checkpoint.js';
import type { ChatSessionResolution } from '../../engine/session/session-routing.js';
import type { Access } from '../../engine/session/session-grants.js';
import { createSharedCodingApprovalService } from '../../engine/approvals/shared-approval-service.js';
import { normalizeWebApiMessage } from '../connectors/web-api.js';
import { readApiSecret, runtimeEnvForRequest, apiSecretHeaderName, isLoopbackRequest } from '../middleware/api-secret.js';
import type { ChatEventRouteOptions } from './chat-events.js';

const db = goromboPersistenceRuntime.sessionDatabase;
const intent = v.pipe(v.string(), v.uuid());
const title = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80));
const create = v.strictObject({ intent, title });
const rename = v.strictObject({ title, titleRevision: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) });
const send = v.strictObject({ intent, text: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(32000)) });
const stop = v.strictObject({ receipt: v.string(), generation: v.number(), confirm: v.literal(true) });
const decision = v.strictObject({ request: v.string(), revision: v.string(), approved: v.boolean(), intent,
  resume: v.optional(v.literal(true)), cancelled: v.optional(v.literal(true)) });
const root = '/api/shared/sessions';
type Run = (event: NormalizedMessageEvent, session: ChatSessionResolution, env: Record<string, unknown>,
  headers: Headers, accepted: () => void) => Promise<{ result: { text: string } }>;

export function makeTurn(event: NormalizedMessageEvent, session: string, intent: string, grantId: string, model: string): Turn {
  const gen = db.ensureRuntimeGeneration(session);
  return { event: event.id, session, generation: gen.generation, instance: gen.instanceId,
    grantId, model, intent, digest: fingerprint(event.text), state: 'reserved', submission: null };
}

export function receiptState(error: unknown) {
  return (error as { outcome?: string })?.outcome === 'aborted' ? 'stopped' : 'failed';
}

function visible(turn?: Turn) {
  return turn && { receipt: turn.event, generation: turn.generation, state: turn.state, model: turn.model };
}

function resolve(c: Context, id?: string) {
  const env = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
  const key = c.req.header('authorization')?.match(/^Bearer ([\w-]+)$/i)?.[1];
  if (!key || !readApiSecret(c.env) || c.req.header(apiSecretHeaderName) || c.req.header('origin')) return;
  const project = String(env.GOROMBO_CODING_PROJECT_ID || 'default');
  return db.grants.authorize(key, project, id);
}

function sessionOf(grant: Access): ChatSessionResolution {
  return { sessionId: grant.sessionId, session: db.getChatSession(grant.sessionId)!, surface: 'tui', created: false };
}

function localDecision(c: Context) {
  return isLoopbackRequest(c) && !c.req.header('sec-fetch-site');
}

async function instance(id: string) {
  const { Orchestrator } = await import('../../agents/orchestrator.js');
  return init(Orchestrator, { id });
}

export function registerDesktopRoutes(app: Hono, run: Run,
  snapshot: NonNullable<ChatEventRouteOptions['loadConversationSnapshot']>) {
  const turns = db.turns;
  const stopping = new Set<string>();
  const headers = (env: Record<string, unknown>) => new Headers({ [apiSecretHeaderName]: readApiSecret(env)! });

  // The waiting row survives a client disconnect between the owner's decision
  // and the original response finishing. Only the winner of reserve may run.
  async function resumePending(env: Record<string, unknown>, sessionId?: string) {
    if (!readApiSecret(env)) return;
    for (const item of turns.waiting(sessionId)) {
      await reconcileApproval(db, item, env, (grant, pending) => {
        const session = sessionOf(grant);
        const { actorId, conversationId, threadId } = session.session;
        const event = normalizeWebApiMessage({ connector: 'tui', actorId: actorId!, conversationId: conversationId!,
          threadId, projectId: grant.projectId,
          text: 'Continue the blocked repository clone using only the reviewed action. Verify and report its outcome.' });
        const turn = makeTurn(event, pending.session, pending.intent, grant.grantId,
          configureRuntimeModels(env).selectedModelCard.displayName);
        const claim = turns.reserve(turn, () => db.recordNormalizedMessageEvent({
          event, sessionId: pending.session, deliveryKind: 'direct-agent',
        }), pending);
        if (claim !== turn) return;
        void run(event, session, env, headers(env), () => {})
          .then(value => turns.transition(event.id, value.result.text.trim() ? 'completed' : 'failed'))
          .catch(error => turns.transition(event.id, receiptState(error)))
          .finally(() => checkWaiting(env, pending.session));
      });
    }
  }

  function checkWaiting(env: Record<string, unknown>, sessionId?: string) {
    // A failed read leaves the intent in SQLite. The next authorized status
    // read can reconcile it without re-sending any accepted submission.
    void resumePending(env, sessionId).catch(() => console.warn('Unable to reconcile pending desktop approval.'));
  }

  // No dependence on the caller's socket after admission. An unacknowledged
  // reservation is never silently submitted again.
  async function recover(turn: Turn, env: Record<string, unknown>) {
    const bound = turns.approvalFor(turn.event);
    if (!turn.submission) {
      turns.transition(turn.event, 'uncertain');
      return;
    }
    try {
      const result = await (await instance(turn.instance)).read(turn.submission);
      const view = await snapshot({ instanceId: turn.instance, headers: headers(env), env });
      if (view) await db.indexFlueConversationSnapshot(turn.session, view).catch(() => {});
      turns.transition(turn.event, result.text.trim() ? 'completed' : 'failed');
    } catch (error) {
      const outcome = (error as { outcome?: string })?.outcome;
      turns.transition(turn.event, outcome ? receiptState(error) : 'uncertain');
      if (outcome === 'aborted') await reconcileStoppedWorkers(turns, env, turn.event);
    }
    if (bound) await finishInterruptedClone(db, bound.requestId, env)
      .catch(() => console.warn('Unable to reconcile an interrupted checkout.'));
  }
  // Recover at gateway initialization, before accepting new turns.
  let initialized = false;
  app.use('/api/*', async (c, next) => {
    if (!initialized) {
      initialized = true;
      const env = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
      for (const turn of turns.pending()) void recover(turn, env).finally(() => checkWaiting(env, turn.session));
      await reconcileStoppedWorkers(turns, env);
      checkWaiting(env);
    }
    if (c.req.path.startsWith(root)) c.header('Cache-Control', 'no-store');
    return next();
  });

  app.post(root, async c => {
    const body = v.safeParse(create, await c.req.json().catch(() => null));
    const grant = resolve(c);
    if (!grant?.permissions.includes('create')) return c.json({ error: 'Creation unavailable.' }, 403);
    if (!body.success) return c.json({ error: 'Expected title and intent.' }, 400);
    const { actorId, conversationId, threadId } = sessionOf(grant).session;
    const project = String(runtimeEnvForRequest(c.env as Record<string, unknown> | undefined).GOROMBO_CODING_PROJECT_ID || 'default');
    const id = db.grants.create(grant, body.output.intent, body.output.title, project, () =>
      db.createChatSession({ origin: 'tui', actorId, conversationId, threadId,
        title: body.output.title, displayName: body.output.title }).sessionId);
    return id && resolve(c, id) ? c.json({ id }, 201) : c.json({ error: 'Scope or intent changed.' }, 409);
  });

  app.post('/api/shared/sessions/:id/rename', async c => {
    const body = v.safeParse(rename, await c.req.json().catch(() => null));
    const grant = resolve(c, c.req.param('id'));
    if (!grant?.permissions.includes('rename')) return c.json({ error: 'Rename unavailable.' }, 403);
    if (!body.success) return c.json({ error: 'Expected a title of 1–80 characters and its revision.' }, 400);
    if (!db.renameChatSession(grant.sessionId, body.output.title, body.output.titleRevision)) {
      return c.json({ error: 'The title changed. Refresh the session before renaming it.' }, 409);
    }
    return c.json({ id: grant.sessionId, title: body.output.title });
  });

  app.post('/api/shared/sessions/:id/turns', async c => {
    const id = c.req.param('id');
    const body = v.safeParse(send, await c.req.json().catch(() => null));
    const grant = resolve(c, id);
    if (!grant?.permissions.includes('send')) return c.json({ error: 'Sending unavailable.' }, 403);
    if (!body.success || body.output.text.startsWith('/')) return c.json({ error: 'Send a message without terminal commands.' }, 400);
    const env = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
    const session = sessionOf(grant);
    const { actorId, conversationId, threadId } = session.session;
    const event = normalizeWebApiMessage({ connector: 'tui', actorId: actorId!, conversationId: conversationId!, threadId,
      projectId: grant.projectId, text: body.output.text });
    const { intent } = body.output;
    const prior = turns.get(id, intent);
    if (prior) {
      if (prior.grantId !== grant.grantId || prior.digest !== fingerprint(event.text)) return c.json({ error: 'Intent conflict.' }, 409);
      return c.json(visible(prior), prior.submission ? 200 : 409);
    }
    if (stopping.has(id)) return c.json({ error: 'Stopping.' }, 409);
    const turn = makeTurn(event, id, intent, grant.grantId, configureRuntimeModels(env).selectedModelCard.displayName);
    const claimed = turns.reserve(turn, () => db.recordNormalizedMessageEvent({ event, sessionId: id, deliveryKind: 'direct-agent' }));
    if (typeof claimed === 'string') return c.json({ error: 'Session busy. Your draft is preserved.' }, 409);
    if (claimed !== turn) return c.json(visible(claimed), claimed.submission ? 200 : 409);
    const admitted = await new Promise<boolean>(done => {
      void run(event, session, env, headers(env), () => done(true))
        .then(value => turns.transition(event.id, value.result.text.trim() ? 'completed' : 'failed'))
        .catch(error => turns.transition(event.id, receiptState(error)))
        .finally(() => { done(false); checkWaiting(env, id); });
    });
    if (!resolve(c, id)) return c.json({ error: 'Access ended.' }, 403);
    return c.json(visible(turns.get(id, intent)), admitted ? 202 : 503);
  });

  app.get('/api/shared/sessions/:id/turns/:intent', c => {
    const id = c.req.param('id');
    const grant = resolve(c, id);
    const turn = grant && turns.get(id, c.req.param('intent'));
    return turn && turn.grantId === grant?.grantId ? c.json(visible(turn)) : c.json({ error: 'Receipt unavailable.' }, 404);
  });
  app.post('/api/shared/sessions/:id/stop', async c => {
    const id = c.req.param('id');
    const body = v.safeParse(stop, await c.req.json().catch(() => null));
    if (!resolve(c, id)?.permissions.includes('stop')) return c.json({ error: 'Stop unavailable.' }, 403);
    const turn = turns.pending(id)[0];
    if (!body.success || !turn || turn.event !== body.output.receipt || turn.generation !== body.output.generation ||
        db.getActiveRuntimeGeneration(id)?.instanceId !== turn.instance || turn.state !== 'running') {
      return c.json({ error: 'Turn changed.' }, 409);
    }
    const handle = await instance(turn.instance);
    if (!resolve(c, id)?.permissions.includes('stop')) return c.json({ error: 'Access ended.' }, 403);
    if (!turns.transition(turn.event, 'stopping', 'running')) return c.json({ error: 'Turn changed.' }, 409);
    stopping.add(id);
    try {
      await handle.abort();
      return c.json({ state: 'stopping' }, 202);
    } catch {
      turns.transition(turn.event, 'running', 'stopping');
      return c.json({ error: 'Stop not confirmed.' }, 503);
    } finally { stopping.delete(id); }
  });

  app.get('/api/shared/sessions/:id/status', async c => {
    const id = c.req.param('id');
    const grant = resolve(c, id);
    if (!grant) return c.json({ error: 'Access ended.' }, 404);
    const env = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
    const allowed = localDecision(c) && grant.permissions.includes('decide');
    if (allowed) await resumePending(env, id);
    const service = allowed ? createSharedCodingApprovalService(env) : undefined;
    const records = await service?.listRecords() ?? [];
    for (const [i, record] of records.entries()) {
      if (!service || record.execution?.status !== 'running' ||
          turns.continuation(record.request.id)?.session !== id) continue;
      await finishInterruptedClone(db, record.request.id, env);
      records[i] = await service.getRecord(record.request.id) ?? record;
    }
    if (!resolve(c, id)) return c.json({ error: 'Access ended.' }, 404);
    const actions = records.map(record => actionView(db, grant, record, env)).filter(action => action !== undefined);
    const recent = actions.filter(a => a.status !== 'pending').slice(-5);
    for (const action of recent) {
      const record = records.find(item => item.request.id === action.id);
      if (record) await reconcileCloneCheckpoint(record, env, action.continuation?.state ?? action.status)
        .catch(() => console.warn('Unable to reconcile a clone checkpoint.'));
    }
    if (!resolve(c, id)) return c.json({ error: 'Access ended.' }, 404);
    const configured = configureRuntimeModels(env).selectedModelCard;
    return c.json({ permissions: grant.permissions, model: configured.displayName, modelKey: configured.key,
      active: visible(turns.pending(id)[0]), last: visible(turns.last(id)),
      actions: [...actions.filter(a => a.status === 'pending'), ...recent] });
  });

  app.post('/api/shared/sessions/:id/decision', async c => {
    const id = c.req.param('id');
    const body = v.safeParse(decision, await c.req.json().catch(() => null));
    const grant = resolve(c, id);
    if (!localDecision(c) || !grant?.permissions.includes('decide')) return c.json({ error: 'Decision unavailable.' }, 403);
    if (!body.success) return c.json({ error: 'Invalid decision.' }, 400);
    const { request, revision, approved, intent, resume, cancelled } = body.output;
    if ((resume && !approved) || (cancelled && approved)) return c.json({ error: 'Invalid decision.' }, 400);
    if (resume && !grant.permissions.includes('send')) return c.json({ error: 'Continuation unavailable.' }, 403);
    const env = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
    const service = createSharedCodingApprovalService(env);
    const prior = await service.getRecord(request);
    const eventId = prior?.request.metadata?.simOneEvent;
    const actor = 'desktop:' + grant.grantId;
    if (!prior || typeof eventId !== 'string' || !db.getSessionNormalizedMessageEvent({ sessionId: id, eventId })
        || revisionOf(prior.request) !== revision || !resolve(c, id)) return c.json({ error: 'Action changed.' }, 409);
    const reason = (resume ? 'resume:' : cancelled ? 'cancel:' : '') + intent;
    const result = async () => {
      if (resume) await resumePending(env, id);
      else await service.getRecord(request).then(saved => saved && reconcileCloneCheckpoint(saved, env))
        .catch(() => console.warn('Unable to update the original clone checkpoint.'));
      if (!resolve(c, id)?.permissions.includes('decide')) return c.json({ error: 'Access ended.' }, 403);
      return c.json({ approved });
    };
    if (prior.decision?.decidedBy === actor && prior.decision.reason === reason && prior.decision.approved === approved)
      return result();
    const action = actionView(db, grant, prior, env);
    if (action?.status !== 'pending' || (resume && !action.canResume)) return c.json({ error: 'Action changed.' }, 409);
    try {
      await service.recordDecision({ requestId: request, approved, decidedBy: actor, reason,
        principal: { id: actor, roles: ['operator'] },
        authorize: current => {
          const access = resolve(c, id);
          const source = currentSource(db, id, eventId);
          if (!access?.permissions.includes('decide') || access.grantId !== grant.grantId ||
              revisionOf(current) !== revision || !source || !['running', 'completed'].includes(source.state)) return false;
          if (resume) {
            if (!access.permissions.includes('send') || !canContinue(current, env)) return false;
            turns.prepareApproval({ session: id, sourceEvent: eventId, requestId: request, revision, intent, grantId: grant.grantId });
          }
          return true;
        } });
    } catch {
      // A concurrent exact retry may have won the file-store compare-and-set.
      const saved = await service.getRecord(request);
      if (saved?.decision?.decidedBy !== actor || saved.decision.reason !== reason ||
          saved.decision.approved !== approved || revisionOf(saved.request) !== revision) {
        checkWaiting(env, id);
        return c.json({ error: 'Action changed or already decided.' }, 409);
      }
    }
    return result();
  });
  return { stopping, checkWaiting };
}
