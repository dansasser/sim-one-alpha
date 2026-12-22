import type { RagQuery, RetrievedContext } from '../../core/types/index.js';
import { publicUrl, readPublicPage } from './public-page.js';
import type { RagProvider } from './providers.js';

// Adapted from dansasser/flue-coding-agent src/tools/web-search.ts.
// Alpha owns the research budget, cache and provenance ledger.
interface DdgEndpoint {
  name: string;
  url: string;
  parse(html: string): SearchResult[];
}

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const MAX_RESULTS = 3;
const RESULT_CAP = 3_000;
const FETCH_TIMEOUT_MS = 30_000;
const USER_AGENT = 'SIM-ONE Research/1.0';

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(Number(d)))
    .replace(/&nbsp;/g, ' ');
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** DuckDuckGo result links are often redirects: /l/?uddg=<encoded>&rut=... */
function unwrapDdgUrl(href: string): string {
  const absolute = href.startsWith('//') ? `https:${href}` : href;
  try {
    const u = new URL(absolute, 'https://duckduckgo.com');
    if ((u.hostname === 'duckduckgo.com' || u.hostname.endsWith('.duckduckgo.com')) && u.pathname.startsWith('/l/')) {
      const uddg = u.searchParams.get('uddg');
      if (uddg) return uddg;
    }
    return absolute;
  } catch {
    return absolute;
  }
}

function isAdOrInternal(href: string): boolean {
  return (
    href.includes('duckduckgo.com/y.js') ||
    href.includes('duckduckgo.com/subs') ||
    href.includes('/ads/') ||
    href.includes('ad_domain')
  );
}

// Bind each snippet to its own preceding result. A missing snippet or
// sponsored result must never move evidence to a different URL.
function parseResults(html: string, lite: boolean): SearchResult[] {
  const results: SearchResult[] = [];
  let pending: Pick<SearchResult, 'title' | 'url'> | undefined;
  for (const match of html.matchAll(/<(a|td(?=[^>]*result-snippet))\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const [, tag, attrs, body] = match;
    if (tag === 'a' && !attrs.includes('result__snippet')) {
      readTitle(attrs, body);
    } else if (pending && attrs.includes(lite ? 'result-snippet' : 'result__snippet')) {
      const snippet = stripTags(body);
      if (snippet) results.push({ ...pending, snippet });
      pending = undefined;
    }
    if (results.length >= MAX_RESULTS) break;
  }
  return results;

  function readTitle(attrs: string, body: string) {
    if (!attrs.includes(lite ? 'result-link' : 'result__a')) return;
    pending = undefined;
    const href = decodeEntities(attrs.match(/href=["']([^"']+)["']/i)?.[1] ?? '');
    const url = unwrapDdgUrl(href);
    const title = stripTags(body);
    if (!title || isAdOrInternal(href) || !/^https?:\/\//i.test(url) || url.includes('duckduckgo.com/l/')) return;
    pending = { title, url };
  }
}

const ENDPOINTS: DdgEndpoint[] = [
  { name: 'lite', url: 'https://lite.duckduckgo.com/lite/', parse: html => parseResults(html, true) },
  { name: 'html', url: 'https://html.duckduckgo.com/html/', parse: html => parseResults(html, false) },
];

function isChallengePage(html: string): boolean {
  return /anomaly\.js|challenge-form|captcha-form/i.test(html);
}

function bound(text: string): string {
  if (text.length <= RESULT_CAP) return text;
  return `${text.slice(0, RESULT_CAP)}\n... [truncated]`;
}

export class DuckDuckGoSearchProvider implements RagProvider {
  readonly id = 'web-search';
  readonly name = 'duckduckgo';
  readonly fetchPage = readPublicPage;
  constructor(private readonly request: typeof fetch = fetch) {}

  async retrieve(query: RagQuery): Promise<RetrievedContext[]> {
    const text = query.text.trim();
    if (!text) return [];
    if (text.length < 3 || text.length > 300) throw new Error('Search requires 3 to 300 characters.');
    const failures: string[] = [];
    for (const endpoint of ENDPOINTS) {
      try {
        const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);

        const response = await this.request(`${endpoint.url}?q=${encodeURIComponent(text)}`, {
          headers: {
            'user-agent': USER_AGENT,
            'accept-language': 'en-US,en;q=0.9',
          },
          signal: timeout,
        });
        // HTTP 202 is DuckDuckGo's challenge/rate-limit state.
        if (response.status === 202 || response.status === 403 || response.status === 429) {
          failures.push(`${endpoint.name}: HTTP ${response.status} (rate-limited/challenge)`);
          continue;
        }
        if (!response.ok) {
          failures.push(`${endpoint.name}: HTTP ${response.status}`);
          continue;
        }
        const html = await response.text();
        if (isChallengePage(html)) {
          failures.push(`${endpoint.name}: challenge page`);
          continue;
        }
        const results = endpoint.parse(html)
          .filter(item => /^https?:\/\//i.test(item.url) && item.snippet.length > 0)
          .slice(0, Math.min(MAX_RESULTS, query.limit ?? MAX_RESULTS));
        if (results.length) {
          return results.map(({ title, url, snippet }, index) => ({
            id: `duckduckgo:${query.eventId}:${index}`,
            provider: 'web-search',
            title: bound(title),
            content: bound(snippet),
            score: 0.8 - index * 0.05,
            metadata: { provider: this.name, searchRoute: endpoint.name, url, evidenceType: 'search-snippet' },
          }));
        }
        failures.push(endpoint.name + ': no usable snippets');
      } catch (error) {
        failures.push(endpoint.name + ': ' + (error as Error).message);
      }
    }
    // DuckDuckGo's topic API can identify an external source even if the
    // general search endpoints are unavailable. Never relax site filters.
    if (!/\b(?:site|filetype|inurl|intitle):/i.test(text)) {
      try {
        const params = new URLSearchParams({ q: text, format: 'json', no_html: '1', no_redirect: '1' });
        const response = await this.request('https://api.duckduckgo.com/?' + params, {
          headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(10_000), redirect: 'error',
        });
        if (!response.ok || response.status !== 200) throw new Error('HTTP ' + response.status);
        const data = await response.json() as Record<string, unknown>;
        const results: RetrievedContext[] = [];
        const seen = new Set<string>();
        const add = (link: unknown, title: unknown, description: unknown) => {
          if (typeof link !== 'string' || !link || results.length >= Math.min(MAX_RESULTS, query.limit ?? MAX_RESULTS)) return;
          let url: URL;
          try { url = publicUrl(link); } catch { return; }
          if (/(^|\.)duckduckgo\.com$/i.test(url.hostname) || seen.has(url.href)) return;
          seen.add(url.href);
          results.push({
            id: 'duckduckgo:' + query.eventId + ':topic:' + results.length,
            provider: 'web-search', title: bound(String(title || text)), content: bound(String(description || title || text)),
            score: 0.75, metadata: { provider: this.name, url: url.href, searchRoute: 'instant-answer',
              evidenceType: 'search-snippet', discoveryWarnings: failures },
          });
        };
        add(data.AbstractURL, data.Heading, data.AbstractText);
        add(data.DefinitionURL, data.Heading, data.Definition);
        if (Array.isArray(data.Results)) for (const item of data.Results) add(item?.FirstURL, data.Heading, item?.Text);
        if (results.length) return results;
        failures.push('instant-answer: no external source');
      } catch (error) {
        failures.push('instant-answer: ' + (error as Error).message);
      }
    }
    throw new Error('DuckDuckGo returned no usable search evidence (' + failures.join('; ') + ').');
  }
}
