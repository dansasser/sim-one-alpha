import type { RagProvider, WebFetchResult } from '../../../../engine/rag/providers.js';
import type { RagQuery, RetrievedContext } from '../../../../core/types/index.js';
import {
  type ResearchRunCache,
  createExpiresAt,
  createSearchCacheKey,
} from '../../../../engine/workers/researcher/research/research-cache.js';

export interface CachedWebSearchProviderOptions {
  cache: ResearchRunCache;
  searchTtlMs: number;
  pageTtlMs: number;
  bypassCacheReads?: boolean;
  now?: Date;
  onPage?: (page: WebFetchResult) => void;
}

export class CachedWebSearchProvider implements RagProvider {
  readonly id = 'web-search';
  readonly name: string;

  constructor(
    private readonly provider: RagProvider,
    private readonly options: CachedWebSearchProviderOptions,
  ) {
    this.name = provider.name ? `cached-${provider.name}` : 'cached-web';
  }

  async retrieve(query: RagQuery): Promise<RetrievedContext[]> {
    const limit = query.limit ?? 5;
    const key = createSearchCacheKey({
      query: query.text,
      provider: this.provider.name ?? this.provider.id,
      limit,
    });
    const now = this.options.now ?? new Date();
    const cached = this.options.bypassCacheReads ? null : await this.options.cache.getSearch(key, now);

    if (cached) {
      return cached.contexts.map((context) => ({
        ...context,
        metadata: {
          ...context.metadata,
          cache: 'hit',
          cacheKey: key,
        },
      }));
    }

    const contexts = await this.provider.retrieve(query);
    await this.options.cache.setSearch({
      key,
      query: query.text,
      provider: this.provider.name ?? this.provider.id,
      limit,
      contexts,
      retrievedAt: now.toISOString(),
      expiresAt: createExpiresAt(this.options.searchTtlMs, now),
    });

    return contexts.map((context) => ({
      ...context,
      metadata: {
        ...context.metadata,
        cache: 'miss',
        cacheKey: key,
      },
    }));
  }

  async fetchPage(url: string): Promise<WebFetchResult> {
    const provider = this.provider as Partial<{ fetchPage(url: string): Promise<WebFetchResult> }>;
    if (typeof provider.fetchPage !== 'function') {
      throw new Error('Configured web search provider does not support page fetch.');
    }

    const now = this.options.now ?? new Date();
    const native = this.provider.name === 'duckduckgo' || this.provider.name?.startsWith('openai-');
    const key = native ? 'native-v2:' + url : url;
    const cached = this.options.bypassCacheReads ? null : await this.options.cache.getPage(key, now);
    if (cached) {
      this.options.onPage?.(cached.page);
      return {
        ...cached.page,
        provider: `${cached.page.provider}:cache`,
      };
    }

    const page = await provider.fetchPage(url);
    this.options.onPage?.(page);
    await this.options.cache.setPage({
      url: key,
      page,
      retrievedAt: now.toISOString(),
      expiresAt: createExpiresAt(this.options.pageTtlMs, now),
    });

    return page;
  }
}
