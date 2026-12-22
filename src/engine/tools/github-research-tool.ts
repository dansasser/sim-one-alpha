import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { goromboPersistenceRuntime } from '../../db.js';
import { readPublicPage, passage } from '../rag/public-page.js';
import type { WebFetchResult } from '../rag/providers.js';
import { retrieveContext } from '../../workflows/retrieval.js';

const input = v.strictObject({
  repository: v.pipe(v.string(), v.regex(/^[\w-]{1,100}\/[\w.-]{1,100}$/)),
  kind: v.picklist(['file', 'issue', 'pull', 'release']),
  path: v.optional(v.pipe(v.string(), v.maxLength(500))),
  ref: v.optional(v.pipe(v.string(), v.maxLength(160))),
  number: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  text: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
});

function segment(value: string) {
  if (!value || value === '.' || value === '..' || /[\\\x00-\x1f]/.test(value)) {
    throw new Error('Invalid repository path or ref.');
  }
  return encodeURIComponent(value);
}

// Public reads only. No Git credentials or access to the coding worker's MCP.
export async function githubPage(data: v.InferOutput<typeof input>, read = readPublicPage) {
  const repository = data.repository.split('/').map(segment).join('/');
  const api = 'https://api.github.com/repos/' + repository;
  let url: string;
  if (data.kind === 'file') {
    if (!data.path) throw new Error('A repository file path is required.');
    const path = data.path.split('/').map(segment).join('/');
    const ref = data.ref || 'HEAD';
    const sha = /^[a-f0-9]{40}$/.test(ref) ? ref :
      (await read(api + '/commits/' + segment(ref), 'application/vnd.github.sha')).content;
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Could not pin repository revision.');
    url = 'https://raw.githubusercontent.com/' + repository + '/' + sha + '/' + path;
  } else if (data.kind === 'release') {
    url = api + '/releases/' + (data.ref ? 'tags/' + segment(data.ref) : 'latest');
  } else {
    if (!data.number) throw new Error('An issue or pull request number is required.');
    url = api + (data.kind === 'issue' ? '/issues/' : '/pulls/') + data.number;
  }
  const page = await read(url, data.kind === 'file' ? undefined : 'application/vnd.github+json');
  if (page.url !== url || !page.digest) throw new Error('GitHub source changed. Confirm the canonical repository.');
  return page;
}

export function createGithubResearchTool(eventId: string, onPage: (page: WebFetchResult) => void) {
  return defineTool({
    name: 'github_research',
    description: 'Read public GitHub evidence by owner/repo. For a file give path and ref (tag, branch or SHA). For a release optionally give a tag in ref. For issue or pull give number. Use text for the question. Never send private identifiers. Cite the returned URL.',
    input,
    async run({ data }) {
      const event = goromboPersistenceRuntime.sessionDatabase.getNormalizedMessageEvent(eventId);
      if (!event) throw new Error('GitHub research requires an active trusted event.');
      const result = await retrieveContext({
        eventId, text: data.text, actorId: event.actor.id, conversationId: event.conversation.id,
        providers: ['github'], caller: 'researcher', limit: 1, webFetch: 'never',
      }, {
        providers: [{
          id: 'github', name: 'public-github',
          async retrieve(query) {
            const page = await githubPage(data);
            onPage(page);
            const content = passage(page.content, query.text, 3600);
            return [{
              id: page.url, provider: 'github', title: data.repository, score: 1, content,
              metadata: { url: page.url, fetchedAt: page.retrievedAt, pageDigest: page.digest,
                excerpted: !!page.truncated || content.length < page.content.length },
            }];
          },
        }],
      });
      if (!result.contexts.length) throw new Error(result.metadata?.providerFailures?.[0]?.message || 'No GitHub evidence.');
      return JSON.stringify({
        status: 'completed', provider: 'github', evidenceType: 'page',
        sources: result.contexts.map(({ content, metadata }) => ({ ...metadata, content })),
      });
    },
  });
}
