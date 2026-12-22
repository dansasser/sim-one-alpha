import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveGoromboRuntimeRoot } from '../../core/config/runtime-root.js';
import type { RagQuery, RetrievedContext } from '../../core/types/index.js';
import type { RagProvider } from './providers.js';
import { publicUrl, readPublicPage } from './public-page.js';

export interface SearchUsage {
  model: string;
  responseId: string;
  searches: number;
  inputTokens: number;
  outputTokens: number;
}

export function recordSearchUsage(env: Record<string, unknown>, usage: SearchUsage) {
  const dir = join(resolveGoromboRuntimeRoot({ env }), 'logs');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, 'openai-search.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), ...usage }) + '\n', { mode: 0o600 });
}

interface OpenAIResponse {
  id: string;
  status: string;
  usage?: { input_tokens: number; output_tokens: number };
  output: Array<{
    type: string;
    action?: { type: string; sources?: { url?: string }[] };
    content?: { annotations?: { type: string; url?: string; title?: string }[] }[];
  }>;
}

// Hosted search provides leads. Only the independently downloaded pages can
// supply quotations, never the generated text of a Responses message.
export class OpenAISearchProvider implements RagProvider {
  readonly id = 'web-search';
  readonly name: string;
  readonly fetchPage = readPublicPage;
  private requested = false;

  constructor(
    private readonly key: string,
    private readonly model: string,
    private readonly report: (usage: SearchUsage) => void,
    private readonly request: typeof fetch = fetch,
  ) {
    this.name = 'openai-' + model;
  }

  async retrieve(query: RagQuery): Promise<RetrievedContext[]> {
    if (!this.key) throw new Error('OpenAI search has no configured credential.');
    if (this.requested) throw new Error('OpenAI search budget reached for this research call.');
    this.requested = true;
    const response = await this.request('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { authorization: 'Bearer ' + this.key, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: this.model, store: false, tools: [{ type: 'web_search' }],
        tool_choice: 'required', max_tool_calls: 1, max_output_tokens: 1200,
        include: ['web_search_call.action.sources'],
        instructions: 'Search once for the supplied public query. List the most relevant primary sources with citations. No summary.',
        input: query.text,
      }),
    });
    if (!response.ok) throw new Error('OpenAI search HTTP ' + response.status);
    const data = await response.json() as OpenAIResponse;
    const searches = data.output.filter(item => item.type === 'web_search_call' && item.action?.type === 'search');
    this.report({
      model: this.model, responseId: data.id, searches: searches.length,
      inputTokens: data.usage?.input_tokens ?? 0, outputTokens: data.usage?.output_tokens ?? 0,
    });
    if (!searches.length) throw new Error('OpenAI returned no search action.');
    const links = new Map<string, string>();
    function add(raw?: string, title?: string) {
      if (!raw) return;
      try {
        const url = publicUrl(raw);
        url.searchParams.delete('utm_source', 'openai');
        if (!links.has(url.href)) links.set(url.href, title?.slice(0, 300) || url.hostname);
      } catch { /* Ignore non-public or malformed results. */ }
    }
    for (const item of data.output) {
      for (const part of item.content ?? []) {
        for (const note of part.annotations ?? []) if (note.type === 'url_citation') add(note.url, note.title);
      }
    }
    for (const search of searches) for (const source of search.action?.sources ?? []) add(source.url);
    return [...links].slice(0, Math.min(query.limit ?? 5, 10)).map(([url, title], index) => ({
      id: 'openai:' + data.id + ':' + index, provider: 'web-search', title, content: title,
      score: 0.8 - index * 0.05, metadata: { provider: 'openai', url, evidenceType: 'search-lead' },
    }));
  }
}
