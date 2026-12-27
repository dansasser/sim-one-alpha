import test from 'node:test';
import type { McpConnection } from '@flue/runtime';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { connectCodingWorkerGithubMcp } from '../engine/workers/coding-worker/github/github-mcp.js';
import { createCodingGitHubTools, githubAccountStatus } from '../engine/workers/coding-worker/github/github-tools.js';
import { runToolForText } from '../engine/tools/direct-tool-runner.js';

function fixture(t: test.TestContext, signedIn = true) {
  const dir = mkdtempSync(join(tmpdir(), 'host with spaces '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN) process.exit(5);
fs.appendFileSync('calls', JSON.stringify(args)+'\\n');
if (args[0] === 'auth' && args[1] === 'status') process.exit(${signedIn ? '0' : '1'});
if (args[1] === 'git-credential') { console.log('password=fixture-only'); process.exit(0); }
if (args[0] !== 'api' || args[2] !== 'github.com') process.exit(6);
if (args[5] === 'user') { console.log(JSON.stringify({login:'sample-account',email:'do-not-export'})); process.exit(0); }
if (args[5].endsWith('/pulls/41')) {
  console.log(JSON.stringify({number:41, head:{sha:'a'.repeat(40),ref:'feature/test',repo:{full_name:'example/repo'}}, base:{repo:{permissions:{pull:true,push:false,private:'do-not-export'}}}}));
  process.exit(0);
}
if (args[5].endsWith('/pulls/42')) {
  console.log(JSON.stringify({number:42, head:{sha:'do-not-export'}, viewerPermission:'unknown', base:{repo:{permissions:{push:'yes'}}}}));
  process.exit(0);
}
if (args[5].includes('reject')) { console.error('sensitive diagnostic'); process.exit(7); }
if (args.includes('--input')) fs.writeFileSync('payload', fs.readFileSync(0));
console.log(JSON.stringify({number:41, title:'Sample', state:'open', html_url:'https://github.com/example/repo/issues/41'}));
`,
    { mode: 0o700 },
  );
  return {
    dir,
    env: {
      HOME: dir,
      PATH: dir + delimiter + process.env.PATH,
      GH_TOKEN: 'ambient',
      GITHUB_TOKEN: 'ambient',
      GITHUB_PERSONAL_ACCESS_TOKEN: 'optional',
      GOROMBO_RUNTIME_ROOT: join(dir, '.gorombo'),
    },
  };
}

test('account status uses the bound local account and exposes no profile or CLI errors', async t => {
  const { env } = fixture(t);
  const binding = await connectCodingWorkerGithubMcp({ env });
  const read = async (config: Parameters<typeof githubAccountStatus>[0]) =>
    JSON.parse(await runToolForText(githubAccountStatus(config), {}));
  assert.deepEqual(await read(binding), { source: 'gh', login: 'sample-account', authenticated: true });
  const failed = await read({ source: 'gh', account: async () => { throw Error('sensitive diagnostic'); } });
  assert.equal(failed.authenticated, null);
  assert.doesNotMatch(JSON.stringify(failed), /sensitive/);
  assert.equal((await read({source: 'mcp'})).authenticated, null);
});

test('read-only PR inspection keeps the head commit and explicit base permissions only when supplied', async t => {
  const { env } = fixture(t);
  const binding = await connectCodingWorkerGithubMcp({ env });
  const tool = createCodingGitHubTools({ client: binding.client }).find(t => t.name === 'coding_github_verify_pr')!;
  const read = async (pullRequestNumber: number) => JSON.parse(await runToolForText(tool,
    { owner: 'example', repo: 'repo', pullRequestNumber })).actions[0].payload.pullRequest;
  const pr = await read(41);
  assert.equal(pr.headRefOid, 'a'.repeat(40));
  assert.equal(pr.headRepository, 'example/repo');
  assert.equal(pr.headRef, 'feature/test');
  assert.deepEqual(pr.repositoryPermissions, { pull: true, push: false });
  assert.equal(pr.viewerPermission, undefined);
  const unknown = await read(42);
  assert.equal(unknown.number, 42);
  assert.equal(unknown.headRefOid, undefined);
  assert.equal(unknown.repositoryPermissions, undefined);
  assert.equal(unknown.viewerPermission, undefined);
  assert.doesNotMatch(JSON.stringify([pr, unknown]), /do-not-export/);
});

test('local account wins, replies pass through typed tools and approved writes stay gated', async (t) => {
  const { dir, env } = fixture(t);
  const binding = await connectCodingWorkerGithubMcp({
    env,
    connect: async () => assert.fail('unexpected PAT connection'),
  });
  assert.equal(binding.source, 'gh');
  const tools = createCodingGitHubTools({ client: binding.client });
  const issue = JSON.parse(
    await runToolForText(
      tools.find((t) => t.name === 'coding_github_read_context')!,
      { owner: 'example', repo: 'repo', issueNumber: 41 },
    ),
  );
  assert.equal(issue.actions[0].payload.issue.number, 41);
  const comment = tools.find((t) => t.name === 'coding_github_comment_pr')!;
  await runToolForText(comment, {
    taskId: 'approval',
    owner: 'example',
    repo: 'repo',
    pullRequestNumber: 41,
    body: 'draft',
  });
  const calls = readFileSync(join(dir, 'calls'), 'utf8');
  assert.match(calls, /repos\/example\/repo\/issues\/41/);
  assert.doesNotMatch(calls, /POST|PATCH|draft/);
});

test('CLI errors stay private, invalid paths are refused and denied reads never switch to a PAT', async (t) => {
  const { env, dir } = fixture(t);
  const binding = await connectCodingWorkerGithubMcp({
    env,
    connect: async () => assert.fail('credential switch'),
  });
  await assert.rejects(binding.client!.getIssue('example', 'reject', 41), (e) => {
    assert.match(String(e), /CLI request failed/);
    assert.doesNotMatch(String(e), /sensitive diagnostic/);
    return true;
  });
  await assert.rejects(binding.client!.getIssue('..', 'repo', 41), /Invalid GitHub/);
  await binding.client!.updateIssue!({
    owner: 'example',
    repo: 'repo',
    issueNumber: 41,
    body: 'argument with $ and spaces',
  });
  assert.doesNotMatch(readFileSync(join(dir, 'calls'), 'utf8'), /argument with/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'payload'), 'utf8')), {
    body: 'argument with $ and spaces',
  });
});

test('no CLI login retains the optional MCP connection and public-only mode', async (t) => {
  const { env } = fixture(t, false);
  const connection = { tools: [], async close() {} };
  const fallback = await connectCodingWorkerGithubMcp({
    env,
    connection: connection as unknown as McpConnection,
  });
  assert.equal(fallback.source, 'mcp');
  const anonymous = await connectCodingWorkerGithubMcp({ env: { ...env, GITHUB_PERSONAL_ACCESS_TOKEN: '' } });
  assert.equal(anonymous.client, undefined);
  assert.equal(anonymous.githubGitEnv, undefined);
});

test('GitHub Git retry is scoped to one operation, including failure cleanup', async (t) => {
  const { dir, env } = fixture(t);
  let file = '',
    attempts = 0;
  const binding = await connectCodingWorkerGithubMcp({
    env,
    gitRunner: async (_args, options) => {
      const path = options.env?.SIM_ONE_GITHUB_TOKEN_FILE;
      if (++attempts === 1) assert.ok(!path);
      else {
        assert.ok(path && existsSync(path));
        file = path;
        assert.doesNotMatch(JSON.stringify(options.env), /fixture-only|ambient/);
      }
      throw Error('fixture failure');
    },
  });
  await assert.rejects(
    binding.client!.createBranchFromPullRequest!({
      owner: 'example',
      repo: 'repo',
      pullRequestNumber: 41,
      branchName: 'trial',
      cwd: dir,
    }),
    /fixture failure/,
  );
  assert.equal(attempts, 2);
  assert.ok(file && !existsSync(file));
});
