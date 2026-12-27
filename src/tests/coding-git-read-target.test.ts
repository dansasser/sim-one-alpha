import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runToolForText } from '../engine/tools/direct-tool-runner.js';
import { InMemoryCodingRepoRegistry } from '../engine/workers/coding-worker/repo/repo-registry.js';
import { createCodingGitTools } from '../engine/workers/coding-worker/tools/coding-git-tools.js';
import { createCodingRepoWorkflowTools } from '../engine/workers/coding-worker/tools/coding-repo-workflow-tools.js';

function fixture(t: TestContext) {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'coding-git-read-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  function checkout(path: string, branch: string) {
    const cwd = join(workspaceRoot, path);
    mkdirSync(cwd, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
    git('init', '-q', '-b', branch);
    writeFileSync(join(cwd, 'note.txt'), branch + '\n');
    git('add', 'note.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Initial');
    return git('rev-parse', 'HEAD');
  }
  function tools(projectRelativePath?: string) {
    const scope = { workspaceRoot, projectRelativePath };
    const all = [
      ...createCodingGitTools(scope),
      ...createCodingRepoWorkflowTools({ ...scope, repoRegistry: new InMemoryCodingRepoRegistry() }),
    ];
    return async (name: string, input: Record<string, unknown> = {}) => {
      const tool = all.find(candidate => candidate.name === name);
      assert.ok(tool);
      return JSON.parse(await runToolForText(tool, input));
    };
  }
  return { workspaceRoot, checkout, tools };
}

const reads = ['coding_repo_git_state', 'coding_git_status', 'coding_git_diff'];

test('a later worker can inspect a clean discovered checkout and its full HEAD', async t => {
  const { checkout, tools } = fixture(t);
  const head = checkout('repos/sim-one-alpha', 'main');
  const read = tools();
  const { discovered } = await read('coding_repo_discover');
  const { repoRelativePath } = discovered[0];
  assert.equal(repoRelativePath, 'repos/sim-one-alpha');
  for (const input of [{}, { repoRelativePath, cwd: repoRelativePath, root: repoRelativePath }]) {
    const state = await read('coding_repo_git_state', input);
    assert.equal(state.repoRelativePath, repoRelativePath);
    assert.equal(state.status.exitCode, 0, state.status.stderr);
    assert.deepEqual(state.git, { branch: 'main', isDirty: false, changedFiles: [], head });
    assert.match((await read('coding_git_status', input)).stdout, /^## main/);
    const diff = await read('coding_git_diff', input);
    assert.equal(diff.exitCode, 0, diff.stderr);
    assert.equal(diff.stdout, '');
  }
});

test('ambiguous reads require a choice and keep status, HEAD and diff in that checkout', async t => {
  const { checkout, tools, workspaceRoot } = fixture(t);
  checkout('repos/one', 'main');
  const repoRelativePath = 'projects/two';
  const head = checkout(repoRelativePath, 'feature');
  writeFileSync(join(workspaceRoot, repoRelativePath, 'note.txt'), 'edited\n');
  const read = tools();
  for (const name of reads) await assert.rejects(read(name), /Multiple checkouts.*repoRelativePath/);
  const state = await read('coding_repo_git_state', { repoRelativePath });
  assert.equal(state.repoRelativePath, repoRelativePath);
  assert.deepEqual(state.git, { branch: 'feature', isDirty: true, changedFiles: ['note.txt'], head });
  assert.match((await read('coding_git_status', { repoRelativePath })).stdout, /^## feature\s+M note.txt/);
  assert.match((await read('coding_git_diff', { repoRelativePath })).stdout, /\+edited/);
  assert.match((await read('coding_git_diff', { repoRelativePath, statOnly: true })).stdout, /1 file changed/);
  await assert.rejects(read('coding_git_status'), /Multiple checkouts/);
});

test('a bound repository cannot switch to a sibling and a Git workspace keeps its own default', async t => {
  const { checkout, tools, workspaceRoot } = fixture(t);
  const rootHead = checkout('.', 'root');
  const head = checkout('repos/one', 'selected');
  checkout('repos/two', 'other');
  const read = tools('repos/one');
  for (const name of reads) {
    await assert.rejects(read(name, { repoRelativePath: 'repos/two' }), /selected coding-worker scope/);
  }
  assert.equal((await read('coding_repo_git_state')).git.head, head);
  assert.match((await read('coding_git_status', { repoRelativePath: 'repos/one' })).stdout, /^## selected/);
  assert.equal((await tools()('coding_repo_git_state')).git.head, rootHead);
  mkdirSync(join(workspaceRoot, 'repos/empty'));
  await assert.rejects(tools('repos/empty')('coding_repo_git_state'), /no Git checkout/);
});

test('an invalid or linked target never falls back to the only checkout', async t => {
  const { checkout, tools, workspaceRoot } = fixture(t);
  checkout('repos/one', 'main');
  mkdirSync(join(workspaceRoot, 'repos/empty'));
  symlinkSync(join(workspaceRoot, 'repos/one'), join(workspaceRoot, 'repos/alias'), 'dir');
  const read = tools();
  for (const repoRelativePath of ['', 'repos/empty', 'repos/missing', 'repos/alias', 'repos/../repos/one', '/repos/one']) {
    await assert.rejects(read('coding_repo_git_state', { repoRelativePath }), /repoRelativePath/);
  }
});
