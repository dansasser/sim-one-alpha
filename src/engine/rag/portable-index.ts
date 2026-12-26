import { originalCollectionId } from './collection-scope.js';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { findSourceProjectRoot, isPathInsideRuntimeRoot, resolveGoromboRuntimeRoot } from '../../core/config/runtime-root.js';
import { embedBatch } from '../embeddings/index.js';
import { createEmbeddingClient } from './embeddings.js';
import type { NormalizedMessageEvent } from '../../core/types/index.js';
import type { ResearchRunRecord } from '../workers/researcher/research/research-run-store.js';

type Env = Record<string, unknown>;
export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const shortId = (text: string) => hash(text).slice(0, 24);
export function collectionId(event: NormalizedMessageEvent, env: Env) {
  if (!event.actor?.id || !event.connector || !event.conversation?.id) throw new Error('Missing Doc Index scope.');
  return originalCollectionId(event.connector, event.actor.id, event.conversation.id,
    event.context?.projectId || env.GOROMBO_CODING_PROJECT_ID || 'default');
}

function setting(value: unknown, fallback: number, min: number, max: number) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('Invalid Doc Index threshold.');
  return n;
}

function isFresh(date: string, env: Env, now: number) {
  const age = now - Date.parse(date);
  return age >= 0 && age <= setting(env.GOROMBO_DOC_INDEX_MAX_AGE_DAYS, 7, 1, 36500) * 86400000;
}

export function retentionProposal(record: ResearchRunRecord, env: Env, now = Date.now()) {
  const { ledger, graph } = record.state;
  const ids = new Set(ledger.claims.flatMap(c => c.citationIds));
  const citations = ledger.citations.filter(c => ids.has(c.id));
  const sources = ledger.fetches.filter(f => citations.some(c => c.url === f.url));
  const threshold = setting(env.GOROMBO_DOC_INDEX_MIN_SCORE, 85, 1, 100);
  const backed = record.status === 'completed' && !record.state.usedSearchSnippets &&
    ledger.claims.length > 0 && ledger.claims.every(c => !c.unsupported && c.citationIds.length) &&
    ids.size === citations.length && citations.every(c => c.status === 'verified' && c.passage.trim().length >= 12 &&
      sources.some(f => f.url === c.url && f.pageDigest && f.contentDigest === c.digestAtCite));
  const fresh = sources.length > 0 && sources.every(f => isFresh(f.retrievedAt, env, now));
  const hosts = new Set(sources.flatMap(f => {
    try { return [new URL(f.url).hostname]; } catch { return []; }
  }));
  const terms = new Set(graph.goal.toLowerCase().match(/[\p{L}\d-]{4,}/gu) ?? []);
  const related = citations.some(c => [...terms].some(word => c.passage.toLowerCase().includes(word)));
  const primary = [...hosts].some(h => /\.(gov|edu)$/i.test(h));
  const pinned = sources.some(f => /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[a-f0-9]{40}\//.test(f.url));
  const points = {
    verified: backed ? 50 : 0, freshness: fresh ? 15 : 0,
    source: primary || pinned || hosts.size > 1 ? 15 : 0,
    relevance: related ? 10 : 0, depth: citations.some(c => c.passage.length >= 24) ? 10 : 0,
  };
  const score = Object.values(points).reduce((a, b) => a + b, 0);
  const eligible = backed && fresh && hosts.size > 0 && score >= threshold;
  const provenance = sources.map(({ url, pageDigest, retrievedAt }) => ({ url, pageDigest, retrievedAt }));
  // Match the existing fingerprint for old entries. Distinct passages
  // from a single URL must coexist, even after a change in the source.
  const evidence = [...new Set(citations.map(c => c.url + '\n' + c.passage))].sort();
  const fingerprint = hash(evidence.join('\n\n'));
  const key = fingerprint.slice(0, 24);
  return {
    summary: { eligible, score, points, threshold, id: key, sources: provenance },
    document: {
      id: key, title: graph.goal.slice(0, 300), fingerprint,
      text: ['# ' + graph.goal, ...ledger.claims.map(c => c.text), ...evidence].join('\n\n'),
      metadata: { kind: 'research', score, points, taskId: record.taskId, sources: provenance },
    },
  };
}

export interface IndexDocument {
  id: string;
  title: string;
  text: string;
  fingerprint: string;
  metadata: Record<string, unknown>;
}
export interface IndexHit {
  id: string;
  title: string;
  relevance: number;
  passage: string;
  provenance: Record<string, unknown>;
}

// Node resolves the preview symlink to the staged package. That package
// shares the source manifest's name but ships engine/ directly, without src/.
export function portableBridgePath(moduleUrl: string, runtimeRoot: string): string {
  const relative = 'engine/rag/portable/bridge.py';
  const installed = join(runtimeRoot, 'sim-one-alpha', relative);
  if (isPathInsideRuntimeRoot(moduleUrl, runtimeRoot)) return installed;
  const project = findSourceProjectRoot(moduleUrl);
  if (!project) return installed;
  const packaged = join(project, relative);
  return existsSync(packaged) ? packaged : join(project, 'src', relative);
}

export class PortableIndex {
  readonly root: string;
  private readonly script: string;
  constructor(private env: Env, collection: string) {
    if (!/^[0-9a-f]{24}$/.test(collection)) throw new Error('Invalid collection.');
    const base = resolveGoromboRuntimeRoot({ env });
    this.root = join(base, 'doc-indexes', collection);
    this.script = portableBridgePath(import.meta.url, base);
  }

  private async call<T>(request: object): Promise<T> {
    for (const folder of ['drop', 'indexed']) await mkdir(join(this.root, folder), { recursive: true, mode: 0o700 });
    return new Promise((resolve, reject) => {
      const child = execFile('python3', ['-I', '-B', this.script], {
        cwd: this.root, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
        timeout: 30000, maxBuffer: 2_000_000, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error('Portable Doc Index failed: ' + (error.code === 'ENOENT' ?
            'Python 3 is required.' : stderr.trim().split('\n').pop()?.slice(0, 180))));
          return;
        }
        try {
          const result = JSON.parse(stdout);
          if (result.error) throw new Error(result.error);
          resolve(result);
        } catch (err) { reject(err); }
      });
      child.stdin?.on('error', reject);
      child.stdin?.end(JSON.stringify(request));
    });
  }

  private async embeddings(texts: string[]) {
    if (this.env.GOROMBO_DOC_INDEX_EMBEDDER === 'configured') {
      const result = await createEmbeddingClient({ env: this.env }).embedBatchWithOutcome(texts);
      if (!result.ok) throw new Error(result.error);
      return { model: result.result.provider + ':' + result.result.modelId, vectors: result.result.vectors };
    }
    return { model: 'onnx-local:all-MiniLM-L6-v2', vectors: await embedBatch(texts) };
  }

  async search(query: string) {
    if (!existsSync(join(this.root, 'index.db'))) {
      await mkdir(join(this.root, 'drop'), { recursive: true, mode: 0o700 });
      return { hits: [] as IndexHit[] };
    }
    const { model, vectors } = await this.embeddings([query]);
    const minRelevance = setting(this.env.GOROMBO_DOC_INDEX_MIN_RELEVANCE, 35, 0, 100) / 100;
    const result = await this.call<{ hits: IndexHit[] }>({ op: 'search', query, vector: vectors[0], model, minRelevance });
    for (const { provenance } of result.hits) {
      if (Array.isArray(provenance.sources)) {
        provenance.stale = !provenance.sources.every(s => isFresh(s.retrievedAt, this.env, Date.now()));
      }
    }
    return result;
  }

  async retain(doc: IndexDocument) {
    const { chunks } = await this.call<{ chunks: string[] }>({ op: 'prepare', text: doc.text });
    const embedded = await this.embeddings(chunks);
    return this.call<{ status: string; id: string; chunks?: number; model?: string; dimensions?: number }>(
      { op: 'retain', ...doc, ...embedded });
  }

  async ingest(filename: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,119}\.(md|txt)$/i.test(filename)) throw new Error('Expected a drop file name.');
    const file = join(this.root, 'drop', filename);
    const info = await lstat(file);
    if (!info.isFile() || info.size > 65536) throw new Error('Expected a regular file of up to 64 KiB.');
    const text = await readFile(file, 'utf8');
    return this.retain({ id: shortId('local:' + filename), title: filename, text, fingerprint: hash(text),
      metadata: { kind: 'local', filename, digest: hash(text) } });
  }

  async remove(id: string) {
    return this.call<{ status: string; id: string }>({ op: 'remove', id });
  }
}
