import { registerDesktopRoutes, makeTurn, receiptState } from './desktop.js';
import type { Hono } from 'hono';
import type { DispatchReceipt } from '@flue/runtime';
import {
  isSessionCreationSlashCommand,
  isSupportedSlashCommand,
  parseSlashCommand,
  type ParsedSlashCommand,
} from '../../engine/commands/slash-commands.js';
import { normalizeWebApiMessage, type WebApiMessageInput } from '../../api/connectors/web-api.js';
import { goromboPersistenceRuntime } from '../../db.js';
import { requireApiSecret, runtimeEnvForRequest } from '../../api/middleware/api-secret.js';
import { configureRuntimeModels, createModelRegistry } from '../../core/models/index.js';
import {
  dispatchOrchestratorMessage,
  type OrchestratorDispatcher,
} from '../../engine/session/durable-orchestrator-session.js';
import {
  createSessionBudgetReport,
  type SessionBudgetReport,
} from '../../engine/session/session-budget.js';
import { renderContinuationContext } from '../../engine/session/continuation-context.js';
import {
  ChatSessionAmbiguousError,
  ChatSessionNotFoundError,
  isGuiSessionManagedConnector,
  resolveChatSession,
  SessionAccessDeniedError,
  type ChatSessionResolution,
} from '../../engine/session/session-routing.js';
import type { AgentDeliveryReference } from '../../engine/session/session-database.js';
import { createChatPrompt } from '../../api/routes/chat-prompt.js';
import { runWithTrustedMessageEvent } from '../../api/ingress/trusted-event-context.js';
import {
  agentConversationUrl,
  responseModelCard,
  type FlueConversationSnapshot,
} from '../../engine/session/flue-conversation.js';
import { loadFlueConversationSnapshot } from '../../engine/session/flue-conversation-loader.js';

export interface ChatEventRouteOptions {
  dispatchOrchestrator?: OrchestratorDispatcher;
  loadConversationSnapshot?: (input: {
    instanceId: string;
    headers: Headers;
    env: Record<string, unknown>;
  }) => Promise<FlueConversationSnapshot | null>;
}

export function registerChatEventRoutes(app: Hono, options: ChatEventRouteOptions = {}): void {
  const dispatchOrchestrator = options.dispatchOrchestrator ?? dispatchOrchestratorMessage;
  const loadConversationSnapshot = options.loadConversationSnapshot
    ?? ((input) => loadFlueConversationSnapshot(
      (path, init, env) => app.request(path, init, env),
      input,
    ));

  const db = goromboPersistenceRuntime.sessionDatabase;
  const { stopping, checkWaiting } = registerDesktopRoutes(app, (event, sessionResolution, runtimeEnv, headers, accepted) =>
    runTurn(event, sessionResolution, runtimeEnv, headers, accepted), loadConversationSnapshot);

  app.post('/api/chat/events', requireApiSecret, async (c) => {
    const headers = new Headers(c.req.raw.headers);
    headers.set('content-type', 'application/json');
    let payload: unknown;

    try {
      payload = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }

    const event = normalizeWebApiMessage(payload as WebApiMessageInput);
    const slashCommand = parseSlashCommand(event.text);

    if (slashCommand && !isSupportedSlashCommand(slashCommand)) {
      goromboPersistenceRuntime.sessionDatabase.recordNormalizedMessageEvent({ event });
      return c.json(createCommandResponse({
        eventId: event.id,
        command: slashCommand,
        text: `Unknown command "${slashCommand.raw}". Supported commands are /new, /clear, /resume, /rename, /compact, and /session.`,
      }));
    }

    if (slashCommand && isGuiSessionManagedConnector(event.connector) && isSessionCreationSlashCommand(slashCommand)) {
      goromboPersistenceRuntime.sessionDatabase.recordNormalizedMessageEvent({ event });
      return c.json(createCommandResponse({
        eventId: event.id,
        command: slashCommand,
        text: `${slashCommand.raw} is handled by the web client session controls. Use the new chat action instead.`,
      }));
    }

    if (slashCommand?.name === 'resume' && !slashCommand.args) {
      goromboPersistenceRuntime.sessionDatabase.recordNormalizedMessageEvent({ event });
      return c.json(createCommandResponse({
        eventId: event.id,
        command: slashCommand,
        text: 'Usage: /resume <session-id-or-name>',
      }), 400);
    }

    if (slashCommand?.name === 'rename' && !slashCommand.args) {
      goromboPersistenceRuntime.sessionDatabase.recordNormalizedMessageEvent({ event });
      return c.json(createCommandResponse({
        eventId: event.id,
        command: slashCommand,
        text: 'Usage: /rename <title>',
      }), 400);
    }

    const requestedSessionId = slashCommand?.name === 'resume'
      ? slashCommand.args
      : typeof (payload as { session?: unknown }).session === 'string'
        ? (payload as { session: string }).session
        : undefined;

    let sessionResolution: ChatSessionResolution;
    try {
      sessionResolution = resolveChatSession({
        event,
        requestedSessionId,
        forceNew: slashCommand ? isSessionCreationSlashCommand(slashCommand) : false,
        title: slashCommand && isSessionCreationSlashCommand(slashCommand) && slashCommand.args
          ? slashCommand.args
          : undefined,
        displayName: slashCommand && isSessionCreationSlashCommand(slashCommand) && slashCommand.args
          ? slashCommand.args
          : undefined,
      });
    } catch (error) {
      goromboPersistenceRuntime.sessionDatabase.recordNormalizedMessageEvent({ event });
      if (error instanceof SessionAccessDeniedError) {
        return c.json({ error: error.message, eventId: event.id }, 403);
      }
      if (error instanceof ChatSessionNotFoundError) {
        return c.json({ error: error.message, eventId: event.id }, 404);
      }
      if (error instanceof ChatSessionAmbiguousError) {
        return c.json({ error: error.message, eventId: event.id }, 409);
      }
      throw error;
    }

    const remember = () => goromboPersistenceRuntime.sessionDatabase.recordNormalizedMessageEvent({
      event,
      sessionId: sessionResolution.sessionId,
      deliveryKind: slashCommand ? 'session-command' : 'direct-agent',
    });
    const tracked = event.connector === 'tui' && (!slashCommand || slashCommand.name === 'compact');
    if (tracked) {
      if (stopping.has(sessionResolution.sessionId)) return c.json({ error: 'Session stopping.' }, 409);
      const env = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
      let admittedModel: string;
      try {
        admittedModel = createModelRegistry(env).selectedModelCard.displayName;
      } catch {
        return c.json({ error: 'Choose a valid chat card in gorombo.config.json before sending a turn.' }, 503);
      }
      const turn = makeTurn(event, sessionResolution.sessionId, event.id, 'terminal', admittedModel);
      const result = db.turns.reserve(turn, remember);
      if (typeof result === 'string') return c.json({ error: 'Session busy.' }, 409);
    } else remember();

    if (slashCommand?.name === 'new') {
      return c.json(createCommandResponse({
        eventId: event.id,
        sessionResolution,
        command: slashCommand,
        text: `Started new session ${sessionResolution.sessionId}.`,
        stream: currentSessionStream(sessionResolution.sessionId),
        ...(slashCommand.args ? { sessionTitle: slashCommand.args } : {}),
      }));
    }

    if (slashCommand?.name === 'clear') {
      return c.json(createCommandResponse({
        eventId: event.id,
        sessionResolution,
        command: slashCommand,
        text: `Cleared conversation. Started new session ${sessionResolution.sessionId}.`,
        stream: currentSessionStream(sessionResolution.sessionId),
        ...(slashCommand.args ? { sessionTitle: slashCommand.args } : {}),
      }));
    }

    if (slashCommand?.name === 'resume') {
      return c.json(createCommandResponse({
        eventId: event.id,
        sessionResolution,
        command: slashCommand,
        text: `Resumed session ${sessionResolution.sessionId}.`,
        stream: currentSessionStream(sessionResolution.sessionId),
      }));
    }

    if (slashCommand?.name === 'session') {
      return c.json(createCommandResponse({
        eventId: event.id,
        sessionResolution,
        command: slashCommand,
        text: `Current session ${sessionResolution.sessionId}.`,
        stream: currentSessionStream(sessionResolution.sessionId),
      }));
    }

    if (slashCommand?.name === 'rename') {
      goromboPersistenceRuntime.sessionDatabase.renameChatSession(
        sessionResolution.sessionId,
        slashCommand.args,
      );

      return c.json(createCommandResponse({
        eventId: event.id,
        sessionResolution,
        command: slashCommand,
        text: `Renamed session ${sessionResolution.sessionId} to "${slashCommand.args}".`,
        sessionTitle: slashCommand.args,
        stream: currentSessionStream(sessionResolution.sessionId),
      }));
    }

    if (slashCommand?.name === 'compact') {
      const runtimeEnv = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
      try {
        const compacted = await runWithTrustedMessageEvent(event, () => compactDurableChatSession({
          sessionResolution,
          command: slashCommand,
          env: runtimeEnv,
          eventId: event.id,
          headers,
          dispatchOrchestrator,
          loadConversationSnapshot,
        }));

        if (tracked) db.turns.transition(event.id, 'completed');
        return c.json(createCommandResponse({
          eventId: event.id,
          sessionResolution,
          command: slashCommand,
          text: `Compacted session ${sessionResolution.sessionId}.`,
          contextBudget: compacted.contextBudget,
          stream: compacted.stream,
        }));
      } catch (error) {
        if (tracked) db.turns.transition(event.id, receiptState(error));
        throw error;
      }
    }

    const runtimeEnv = runtimeEnvForRequest(c.env as Record<string, unknown> | undefined);
    try {
      const value = await runTurn(event, sessionResolution, runtimeEnv, headers);
      if (tracked) db.turns.transition(event.id, value.result.text.trim() ? 'completed' : 'failed');
      return c.json(value);
    } catch (error) {
      if (tracked) db.turns.transition(event.id, receiptState(error));
      throw error;
    } finally {
      if (tracked) checkWaiting(runtimeEnv, sessionResolution.sessionId);
    }
  });

  async function runTurn(
    event: ReturnType<typeof normalizeWebApiMessage>, sessionResolution: ChatSessionResolution,
    runtimeEnv: Record<string, unknown>, headers: Headers, accepted?: () => void,
  ) {
    const generation = goromboPersistenceRuntime.sessionDatabase.ensureRuntimeGeneration(
      sessionResolution.sessionId,
    );
    const chatPrompt = createChatPrompt(event);
    let persistedSubmissionId: string | undefined;
    const persistAdmission = (receipt: DispatchReceipt): void => {
      if (persistedSubmissionId === receipt.submissionId) {
        return;
      }
      const admittedDelivery = createAgentDeliveryReference(
        generation.instanceId,
        receipt,
      );
      db.turns.accept(event.id, receipt.submissionId, () => db.recordNormalizedMessageEvent({
        event,
        sessionId: sessionResolution.sessionId,
        deliveryKind: 'direct-agent',
        deliveryId: receipt.submissionId,
        delivery: admittedDelivery,
        acceptedAt: receipt.acceptedAt,
      }));
      accepted?.();
      persistedSubmissionId = receipt.submissionId;
    };
    const dispatchResult = await runWithTrustedMessageEvent(event, () => dispatchOrchestrator({
      instanceId: generation.instanceId,
      message: chatPrompt,
      idempotencyKey: event.id,
      onAccepted: persistAdmission,
      initialData: {
        productSessionId: sessionResolution.sessionId,
        generation: generation.generation,
        ...(generation.continuationSummary
          ? { continuationSummary: generation.continuationSummary }
          : {}),
      },
    }));
    persistAdmission(dispatchResult.receipt);
    const delivery = createAgentDeliveryReference(
      generation.instanceId,
      dispatchResult.receipt,
    );
    const contextProjection = await createContextUsageProjection({
      sessionId: sessionResolution.sessionId,
      submissionId: dispatchResult.receipt.submissionId,
      env: runtimeEnv,
      headers,
      loadConversationSnapshot,
    });
    if (contextProjection.snapshot) {
      await indexConversationSnapshot(
        sessionResolution.sessionId,
        contextProjection.snapshot,
      );
    }

    return {
      result: {
        text: dispatchResult.reply.text,
        data: dispatchResult.reply.data,
        ...(dispatchResult.reply.metadata ? { metadata: dispatchResult.reply.metadata } : {}),
      },
      submissionId: dispatchResult.receipt.submissionId,
      submission: {
        id: dispatchResult.receipt.submissionId,
        acceptedAt: dispatchResult.receipt.acceptedAt,
        uid: dispatchResult.receipt.uid,
      },
      streamUrl: delivery.streamUrl,
      stream: {
        instanceId: generation.instanceId,
        url: delivery.streamUrl,
        nextOffset: '-1',
      },
      event: {
        id: event.id,
        connector: event.connector,
        messageKind: event.kind,
        receivedAt: event.receivedAt,
      },
      session: {
        id: sessionResolution.sessionId,
        surface: sessionResolution.surface,
        created: sessionResolution.created,
      },
      contextUsage: contextProjection.contextUsage,
    };
  }
}

function createCommandResponse(input: {
  eventId: string;
  command: ParsedSlashCommand;
  text: string;
  sessionResolution?: ChatSessionResolution;
  sessionTitle?: string;
  contextBudget?: DurableChatContextBudget;
  stream?: ChatStreamReference;
}): {
  result: {
    text: string;
    command: {
      name: string;
      handled: boolean;
    };
    contextBudget?: DurableChatContextBudget;
  };
  event: {
    id: string;
  };
  session?: {
    id: string;
    surface: ChatSessionResolution['surface'];
    created: boolean;
    title?: string;
  };
  contextUsage?: ContextUsageProjection;
  stream?: ChatStreamReference;
} {
  const sessionTitle = input.sessionTitle ?? input.sessionResolution?.session.displayName;
  return {
    result: {
      text: input.text,
      command: {
        name: input.command.name,
        handled: true,
      },
      ...(input.contextBudget ? { contextBudget: input.contextBudget } : {}),
    },
    event: {
      id: input.eventId,
    },
    ...(input.contextBudget
      ? { contextUsage: projectContextUsage(input.contextBudget) }
      : {}),
    ...(input.stream ? { stream: input.stream } : {}),
    ...(input.sessionResolution
      ? {
          session: {
            id: input.sessionResolution.sessionId,
            surface: input.sessionResolution.surface,
            created: input.sessionResolution.created,
            ...(sessionTitle ? { title: sessionTitle } : {}),
          },
        }
      : {}),
  };
}

interface ChatStreamReference {
  instanceId: string;
  url: string;
  nextOffset: '-1';
}

function currentSessionStream(sessionId: string): ChatStreamReference {
  const generation = goromboPersistenceRuntime.sessionDatabase.ensureRuntimeGeneration(sessionId);
  return {
    instanceId: generation.instanceId,
    url: agentConversationUrl(generation.instanceId),
    nextOffset: '-1',
  };
}

interface DurableChatContextBudget extends SessionBudgetReport {
  compactedBeforePrompt: boolean;
  prePromptStatus: SessionBudgetReport['status'];
  prePromptEstimatedUsedTokens: number;
  lastPromptEstimateTokens: number;
}

type ContextUsageProjection =
  | {
      available: false;
    }
  | {
      available: true;
      source: 'session-budget';
      modelSpecifier: string;
      usedTokens: number;
      capacityTokens: number;
    };

async function createContextUsageProjection(input: {
  sessionId: string;
  submissionId: string;
  env: Record<string, unknown>;
  headers: Headers;
  loadConversationSnapshot: NonNullable<ChatEventRouteOptions['loadConversationSnapshot']>;
}): Promise<{
  contextUsage: ContextUsageProjection;
  snapshot?: FlueConversationSnapshot;
}> {
  try {
    const generations = goromboPersistenceRuntime.sessionDatabase.listRuntimeGenerations(input.sessionId);
    const active = generations.at(-1);
    if (!active) {
      return { contextUsage: unavailableContextUsage() };
    }
    const snapshot = await input.loadConversationSnapshot({
      instanceId: active.instanceId,
      headers: input.headers,
      env: input.env,
    });
    if (!snapshot) {
      return { contextUsage: unavailableContextUsage() };
    }
    const settlement = snapshot.settlements.find(entry => entry.submissionId === input.submissionId);
    const answerId = settlement?.answeredBySubmissionId ?? input.submissionId;
    const answer = snapshot.messages.findLast(message => message.submissionId === answerId &&
      message.role === 'assistant' && message.purpose === 'assistant' && message.display === 'visible');
    const recorded = responseModelCard(answer);
    const meta = answer?.metadata?.simOne;
    if (!recorded && meta && typeof meta === 'object' && 'modelSpecifier' in meta) {
      return { contextUsage: unavailableContextUsage(), snapshot };
    }
    // Older snapshots have no card metadata. Retain their legacy budget calculation.
    const modelCard = recorded ?? configureRuntimeModels(input.env).selectedModelCard;
    return {
      contextUsage: projectContextUsage(createSessionBudgetReport({
        sessionId: input.sessionId,
        modelCard,
        snapshots: [snapshot],
        compactions: Math.max(0, generations.length - 1),
      })),
      snapshot,
    };
  } catch {
    return { contextUsage: unavailableContextUsage() };
  }
}

export async function indexConversationSnapshot(
  sessionId: string,
  snapshot: FlueConversationSnapshot,
): Promise<void> {
  try {
    await goromboPersistenceRuntime.sessionDatabase.indexFlueConversationSnapshot(
      sessionId,
      snapshot,
    );
  } catch (error) {
    console.error(
      '[WARN] Flue 2 session memory indexing failed:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function createAgentDeliveryReference(
  instanceId: string,
  receipt: DispatchReceipt,
): AgentDeliveryReference {
  return {
    submissionId: receipt.submissionId,
    instanceId,
    uid: receipt.uid,
    streamUrl: agentConversationUrl(instanceId),
  };
}

function projectContextUsage(report: SessionBudgetReport): ContextUsageProjection {
  if (!Number.isFinite(report.usableInputTokens) || report.usableInputTokens <= 0) {
    return unavailableContextUsage();
  }

  return {
    available: true,
    source: 'session-budget',
    modelSpecifier: report.modelSpecifier,
    usedTokens: Math.min(
      Math.max(0, Math.floor(report.estimatedUsedTokens)),
      report.usableInputTokens,
    ),
    capacityTokens: report.usableInputTokens,
  };
}

function unavailableContextUsage(): ContextUsageProjection {
  return { available: false };
}

async function compactDurableChatSession(input: {
  sessionResolution: ChatSessionResolution;
  command: ParsedSlashCommand;
  env: Record<string, unknown>;
  eventId: string;
  headers: Headers;
  dispatchOrchestrator: OrchestratorDispatcher;
  loadConversationSnapshot: NonNullable<ChatEventRouteOptions['loadConversationSnapshot']>;
}): Promise<{ contextBudget: DurableChatContextBudget; stream: ChatStreamReference }> {
  const modelCard = configureRuntimeModels(input.env).selectedModelCard;
  const sessionId = input.sessionResolution.sessionId;
  const active = goromboPersistenceRuntime.sessionDatabase.ensureRuntimeGeneration(sessionId);
  const result = await input.dispatchOrchestrator({
    instanceId: active.instanceId,
    message: {
      kind: 'signal',
      type: 'sim_one_compact',
      tagName: 'session_compaction',
      attributes: {
        productSessionId: sessionId,
        generation: String(active.generation),
      },
      body: `Create a concise continuation summary for the next runtime generation of this product session. Preserve user decisions, active tasks, constraints, names, paths, and unresolved work. Return only the summary text. Command: ${input.command.raw}`,
    },
    onAccepted: receipt => goromboPersistenceRuntime.sessionDatabase.turns.accept(
      input.eventId, receipt.submissionId, () => {},
    ),
    idempotencyKey: `compact:${input.eventId}`,
    initialData: {
      productSessionId: sessionId,
      generation: active.generation,
      ...(active.continuationSummary ? { continuationSummary: active.continuationSummary } : {}),
    },
  });
  const generation = goromboPersistenceRuntime.sessionDatabase.rotateRuntimeGeneration({
    sessionId,
    expectedInstanceId: active.instanceId,
    continuationSummary: result.reply.text,
    compactionSubmissionId: result.receipt.submissionId,
  });

  const contextBudget = createSessionBudgetReport({
    sessionId,
    modelCard,
    snapshots: [],
    compactions: generation.generation,
    additionalHistoryText: renderContinuationContext({
      productSessionId: sessionId,
      generation: generation.generation,
      continuationSummary: result.reply.text,
    }),
  });

  return {
    contextBudget: {
      ...contextBudget,
      compactedBeforePrompt: true,
      prePromptStatus: contextBudget.status,
      prePromptEstimatedUsedTokens: contextBudget.estimatedUsedTokens,
      lastPromptEstimateTokens: contextBudget.estimatedPromptTokens,
    },
    stream: {
      instanceId: generation.instanceId,
      url: agentConversationUrl(generation.instanceId),
      nextOffset: '-1',
    },
  };
}
