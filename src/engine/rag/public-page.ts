import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import domino from '@mixmark-io/domino';
import Turndown from 'turndown';
import type { WebFetchResult } from './providers.js';

// Adapted from flue-research-agent web-fetch. Bound the transfer separately
// from the evidence window. Never run page scripts or load linked assets.
const maxBytes = 4_000_000;
const maxChars = 200_000;

export function publicAddress(address: string): boolean {
  if (!isIP(address)) return false;
  const ip = ipaddr.process(address);
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || /^[23]/i.test(ip.toNormalizedString()));
}

export function publicUrl(raw: string): URL {
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      !host || host.endsWith('.local') || host === 'localhost' || (isIP(host) && !publicAddress(host))) {
    throw new Error('Page reader requires a public HTTP(S) URL on its standard port.');
  }
  url.hash = '';
  return url;
}

export function extractPage(url: string, body: string, type: string): WebFetchResult {
  let title = '';
  let text = body;
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    const doc = domino.createDocument(body);
    title = doc.title.trim().slice(0, 300);
    // MediaWiki places language menus and a large infobox before its lead.
    const wiki = doc.querySelector('#mw-content-text .mw-parser-output');
    if (wiki) {
      for (const item of Array.from(wiki.querySelectorAll('.infobox, .navbox, .mw-editsection, sup.reference, .hatnote'))) {
        item.parentNode?.removeChild(item);
      }
    }
    const root = wiki ?? doc.querySelector('main article:only-of-type') ?? doc.querySelector('main') ??
      doc.querySelector('article') ?? doc.body;
    const converter = new Turndown({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
    // Keep visible link labels contiguous for quotation, without tracking links or image payloads.
    converter.addRule('labels', { filter: 'a', replacement: (content) => content });
    converter.remove(['nav','script','style','noscript','footer','form','svg','button','iframe','template','img']);
    text = converter.turndown(root);
  } else if (!['text/plain', 'text/markdown', 'application/json', 'application/vnd.github.sha'].includes(type)) {
    throw new Error('Unsupported page format.');
  }
  text = text.trim();
  if (!text || /^(?:just a moment|access denied|attention required|verify you are human)/i.test(title)) {
    throw new Error('Page returned no usable content.');
  }
  const content = text.slice(0, maxChars);
  return {
    url, title, content, links: [], provider: 'native-http', retrievedAt: new Date().toISOString(),
    digest: createHash('sha256').update(content).digest('hex'), truncated: text.length > maxChars,
  };
}

export async function readPublicPage(raw: string, accept: string = 'text/html, text/markdown, text/plain, application/json'): Promise<WebFetchResult> {
  const signal = AbortSignal.timeout(15_000);
  let url = publicUrl(raw);
  for (let hop = 0; hop <= 4; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await lookup(host, { all: true, order: 'ipv4first' });
    if (!addresses.length || addresses.some(a => !publicAddress(a.address))) {
      throw new Error('Page destination is outside public address space.');
    }
    const { address, family } = addresses[0];
    // Pin the checked address for this connection, retaining the URL for Host and TLS.
    const get = url.protocol === 'https:' ? httpsGet : httpGet;
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      get(url, {
        signal, agent: false, family,
        lookup: (_name, _opts, done) => done(null, address, family),
        headers: { 'user-agent': 'SIM-ONE Research/1.0', accept },
      }, resolve).once('error', reject);
    });
    try {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        url = publicUrl(new URL(response.headers.location, url).href);
        continue;
      }
      if (status !== 200) throw new Error('Page returned HTTP ' + status);
      const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? '';
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error('Page exceeds transfer limit.');
        chunks.push(chunk);
      }
      return extractPage(url.href, Buffer.concat(chunks).toString('utf8'), type);
    } finally {
      response.destroy();
    }
  }
  throw new Error('Page redirect limit reached.');
}

// Select contiguous text from the extracted page. Never splice a quote together.
export function passage(text: string, query: string, limit: number): string {
  if (text.length <= limit) return text;
  const terms = new Set(query.toLowerCase().replace(/site:\S+/g, '').match(/[\p{L}\d_-]{3,}/gu) ?? []);
  let best = 0;
  let score = -1;
  for (let i = 0; i < text.length; i += Math.max(1, Math.floor(limit / 2))) {
    const window = text.slice(i, i + limit).toLowerCase();
    let hits = 0;
    for (const term of terms) if (window.includes(term)) hits++;
    if (hits > score) { best = i; score = hits; }
  }
  return text.slice(best, best + limit);
}
