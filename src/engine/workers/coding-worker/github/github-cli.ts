import { execFile } from 'node:child_process';
import { delimiter, isAbsolute } from 'node:path';
import { createGithubGitCredentialEnv } from './github-pat.js';

type Fields = Record<string, unknown>;
type Result = Record<string, any>;

// Host code only. Neither the model nor the checkout supplies a CLI command,
// executable, host, endpoint, shell string or credential source.
export async function localGithub(env: Record<string, unknown>) {
  if (typeof env.PATH !== 'string') return;
  const path = env.PATH.split(delimiter).filter(isAbsolute).join(delimiter);
  if (!path) return;
  const host: NodeJS.ProcessEnv = {
    PATH: path,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_HOST: 'github.com',
  };
  for (const key of [
    'HOME',
    'XDG_CONFIG_HOME',
    'GH_CONFIG_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR',
    'SystemRoot',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HTTPS_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
  ]) {
    const value = env[key];
    if (typeof value === 'string' && value) host[key] = value;
  }
  if (!host.HOME && !host.USERPROFILE && !host.GH_CONFIG_DIR) return;
  const run = (args: string[], input = '') =>
    new Promise<string>((resolve, reject) => {
      const child = execFile(
        'gh',
        args,
        {
          env: host,
          cwd: host.HOME || host.USERPROFILE,
          timeout: 20000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        },
        (error, stdout) => {
          if (error)
            reject(
              new Error(
                'Local GitHub CLI request failed. Check gh authentication and repository permissions on the gateway.',
              ),
            );
          else resolve(stdout);
        },
      );
      child.stdin?.on('error', () => {}).end(input);
    });
  try {
    await run(['auth', 'status', '--hostname', 'github.com']);
  } catch {
    return;
  }

  async function api(route: string, method = 'GET', body?: Fields): Promise<Result> {
    const result = await run(
      ['api', '--hostname', 'github.com', '--method', method, route, ...(body ? ['--input', '-'] : [])],
      body ? JSON.stringify(body) : '',
    );
    try {
      return result.trim() ? JSON.parse(result) : {};
    } catch {
      throw new Error('Invalid response from the local GitHub CLI.');
    }
  }
  async function graphql(query: string, variables: Fields) {
    const response = await api('graphql', 'POST', { query, variables });
    if (response.errors?.length || !response.data)
      throw new Error('GitHub did not complete the requested operation.');
    return response.data;
  }
  return {
    // Use GitHub CLI's Git credential protocol only on the existing scoped,
    // approved Git path. Bubblewrap never gets the owner's gh configuration.
    async account() {
      // Only the verified public login leaves the host. Do not infer repository
      // permissions or expose the profile, environment, token or CLI output.
      const { login } = await api('user');
      if (typeof login !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(login)) {
        throw new Error('GitHub did not return a valid login.');
      }
      return login;
    },
    async gitEnv() {
      const response = await run(['auth', 'git-credential', 'get'], 'protocol=https\nhost=github.com\n\n');
      const password = /^password=([^\r\n]+)$/m.exec(response)?.[1];
      if (!password) throw new Error('The local GitHub CLI has no Git credential for github.com.');
      return createGithubGitCredentialEnv(
        { GOROMBO_RUNTIME_ROOT: env.GOROMBO_RUNTIME_ROOT, GITHUB_PERSONAL_ACCESS_TOKEN: password },
        true,
      );
    },
    async call(name: string, fields: Fields): Promise<unknown> {
      const { owner, repo, pullNumber, issue_number, body, title, base, head, draft, organization } = fields;
      const root = 'repos/' + segment(owner) + '/' + segment(repo);
      const pr = () => root + '/pulls/' + number(pullNumber);
      const issue = () => root + '/issues/' + number(issue_number);
      const list = '?per_page=100&state=' + encodeURIComponent(String(fields.state ?? 'open').toLowerCase());
      switch (name) {
        case 'issue_read':
          return api(issue());
        case 'list_issues': {
          const rows = await api(root + '/issues' + list);
          if (!Array.isArray(rows)) throw new Error('Invalid GitHub issue list.');
          return rows.filter((row) => !row.pull_request);
        }
        case 'list_pull_requests':
          return api(root + '/pulls' + list);
        case 'pull_request_read':
          switch (fields.method) {
            case 'get':
              return api(pr());
            case 'get_comments':
              return api(root + '/issues/' + number(pullNumber) + '/comments?per_page=100');
            case 'get_check_runs': {
              const sha = (await api(pr())).head.sha;
              return api(root + '/commits/' + segment(sha) + '/check-runs?per_page=100');
            }
            case 'get_review_comments': {
              const data = await graphql(
                `
                  query ($owner: String!, $repo: String!, $number: Int!) {
                    repository(owner: $owner, name: $repo) {
                      pullRequest(number: $number) {
                        reviewThreads(first: 100) {
                          nodes {
                            id
                            isResolved
                            isOutdated
                            path
                            line
                            originalLine
                            comments(first: 50) {
                              nodes {
                                databaseId
                                body
                                createdAt
                                updatedAt
                                author {
                                  login
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                `,
                { owner, repo, number: number(pullNumber) },
              );
              return data.repository.pullRequest.reviewThreads.nodes.map((thread: Result) => ({
                ...thread,
                comments: thread.comments.nodes.map((comment: Result) => ({
                  ...comment,
                  id: comment.databaseId,
                })),
              }));
            }
          }
          break;
        case 'actions_run_trigger':
          return api(
            root +
              '/actions/runs/' +
              number(fields.run_id) +
              (fields.method === 'rerun_failed_jobs' ? '/rerun-failed-jobs' : '/rerun'),
            'POST',
          );
        case 'fork_repository':
          return api(root + '/forks', 'POST', { organization });
        case 'create_pull_request':
          return api(root + '/pulls', 'POST', { title, body, head, base, draft });
        case 'update_pull_request':
          if (typeof draft === 'boolean') {
            const id = (await api(pr())).node_id;
            const op = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
            const result = await graphql(
              'mutation($id:ID!){' + op + '(input:{pullRequestId:$id}){pullRequest{id url}}}',
              { id },
            );
            return result[op].pullRequest;
          }
          return api(pr(), 'PATCH', { title, body, base });
        case 'issue_write':
          return api(issue(), 'PATCH', { title, body });
        case 'add_issue_comment':
          return api(issue() + '/comments', 'POST', { body });
        case 'add_reply_to_pull_request_comment':
          return api(pr() + '/comments/' + number(fields.commentId) + '/replies', 'POST', { body });
        case 'review_comment': {
          const commit = fields.commitId ?? (await api(pr())).head.sha;
          return api(pr() + '/comments', 'POST', {
            body,
            commit_id: commit,
            path: fields.path,
            line: fields.line,
            side: fields.side ?? 'RIGHT',
          });
        }
        case 'pull_request_review_write': {
          if (fields.method !== 'resolve_thread' && fields.method !== 'unresolve_thread') break;
          const op = fields.method === 'resolve_thread' ? 'resolveReviewThread' : 'unresolveReviewThread';
          const result = await graphql('mutation($id:ID!){' + op + '(input:{threadId:$id}){thread{id}}}', {
            id: fields.threadId,
          });
          return result[op].thread;
        }
      }
      throw new Error('Unsupported GitHub operation.');
    },
  };
}

function segment(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(value) || value === '.' || value === '..')
    throw new Error('Invalid GitHub repository component.');
  return value;
}

function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error('Invalid GitHub item number.');
  return value;
}
