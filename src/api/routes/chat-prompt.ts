import type { NormalizedMessageEvent } from '../../core/types/index.js';

const eventMarker = '\nSafe event:\n';
const ending = '\n\nAnswer the user message naturally and keep the response concise.';

export function chatPromptEventId(body: string): string {
  const index = body.indexOf(eventMarker);
  const prompt = body.trimEnd();
  if (index < 0 || !prompt.endsWith(ending)) throw new Error('Missing normalized chat event.');
  const event = JSON.parse(prompt.slice(index + eventMarker.length, -ending.length));
  if (typeof event?.eventId !== 'string' || !event.eventId) throw new Error('Missing chat event ID.');
  return event.eventId;
}

export function createChatPrompt(event: NormalizedMessageEvent): string {
  const safeEvent = {
    eventId: event.id,
    connector: event.connector,
    messageKind: event.kind,
    receivedAt: event.receivedAt,
    ...(event.actor.displayName ? { actorDisplayName: event.actor.displayName } : {}),
    ...(event.context?.workflow ? { workflow: event.context.workflow } : {}),
    ...(event.context?.task ? { task: event.context.task } : {}),
    text: event.text,
  };

  return `
You are handling a normalized chat event for this AI employee system.

Before you answer:
1. The orchestrator activates load_protocols for eventId: "${event.id}" before reasoning. Use those rules throughout this task. Do not pass or invent clientId, projectId, raw payloads, or other hidden identifiers.
2. Do not perform web search directly and do not call web-capable retrieval tools from the orchestrator.
3. Use the Flue task tool with agent: "researcher" for any current, external, web, source-backed, or research task. The researcher owns web_research and decides how many searches or fetches are needed.
4. Use retrieve_memory with eventId: "${event.id}" when stored conversation or project memory would help. Do not pass or invent actorId or conversationId.
5. If research metadata reports providerFailures, say that plainly when it affects confidence and continue with the best available context.
6. If a specific provider is still a placeholder, say that plainly and continue with the best available answer.
7. If this event came from Telegram, send the final user-facing response with the telegram_reply tool. Its destination is bound from the verified delivery; pass only the response text and optional format.
${eventMarker}${JSON.stringify(safeEvent, null, 2)}${ending}
`;
}
