import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { goromboPersistenceRuntime } from '../../db.js';
import {
  readNonNegativeInteger,
  readPositiveInteger,
  readResearchDepth,
  readResearchFreshness,
  readWebFetchMode,
} from '../../core/utils/input.js';
import { runWebResearch } from '../../workflows/web-research.js';

export function createWebResearchTool(onPage?: (page: import('../rag/providers.js').WebFetchResult) => void) {
  return defineTool({
    name: 'web_research',
    description:
      'Researcher-only tool that runs the web research workflow with query planning, caching, web search, page fetch, source packing, and confidence metadata. Scope is derived from the trusted persisted eventId.',
    input: v.object({
      eventId: v.string(),
      text: v.string(),
      depth: v.optional(v.string()),
      maxQueries: v.optional(v.union([v.number(), v.string()])),
      maxFetches: v.optional(v.union([v.number(), v.string()])),
      maxContextTokens: v.optional(v.union([v.number(), v.string()])),
      webFetch: v.optional(v.string()),
      limit: v.optional(v.union([v.number(), v.string()])),
      freshness: v.optional(v.string()),
      minSources: v.optional(v.union([v.number(), v.string()])),
      maxIterations: v.optional(v.union([v.number(), v.string()])),
    }),
    run: async ({ data: {
      eventId,
      text,
      depth,
      maxQueries,
      maxFetches,
      maxContextTokens,
      webFetch,
      limit,
      freshness,
      minSources,
      maxIterations,
    } }) => {
      const event = goromboPersistenceRuntime.sessionDatabase.getNormalizedMessageEvent(eventId);
      if (!event) {
        throw new Error('web_research requires a trusted eventId persisted by chat ingress.');
      }

      return JSON.stringify(
        await runWebResearch({
          eventId: String(eventId),
          text: String(text),
          actorId: event.actor.id,
          conversationId: event.conversation.id,
          depth: readResearchDepth(depth),
          maxQueries: readPositiveInteger(maxQueries),
          maxFetches: readNonNegativeInteger(maxFetches),
          maxContextTokens: readPositiveInteger(maxContextTokens),
          webFetch: readWebFetchMode(webFetch),
          limit: readPositiveInteger(limit),
          freshness: readResearchFreshness(freshness),
          minSources: readPositiveInteger(minSources),
          maxIterations: readPositiveInteger(maxIterations),
        }, { onPage }),
      );
    },
  });
}

export const webResearchTool = createWebResearchTool();
