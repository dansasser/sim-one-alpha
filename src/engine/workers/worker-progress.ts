import type { ToolDefinition } from '@flue/runtime';

export interface WorkerProgress {
  taskId: string;
  stage: string;
  file?: string;
  count?: number;
  total?: number;
  added?: number;
  removed?: number;
}

const stages = new Map<string, string>([
  ['github_account_status', 'account'], ['coding_repo_discover', 'repository'],
  ['coding_github_read_context', 'github-read'], ['coding_github_verify_pr', 'github-verify'],
  ['coding_github_list_issues', 'github-issues'], ['coding_github_list_prs', 'github-prs'],
  ['coding_github_branch_from_pr', 'github'], ['coding_github_review_comment', 'github'],
  ['coding_github_rerun_check', 'github'], ['coding_github_fork_repo', 'github'],
  ['coding_github_request_approval', 'approval'], ['coding_github_update_pr', 'github'],
  ['coding_github_set_pr_ready', 'github'], ['coding_github_comment_pr', 'github'],
  ['coding_github_update_issue', 'github'], ['coding_github_update_review_thread', 'github'],
  ['coding_repo_list_files', 'files'], ['coding_repo_read_file', 'read'],
  ['coding_repo_write_file', 'write'], ['coding_repo_apply_patch', 'edit'],
  ['coding_repo_apply_exact_edit', 'edit'], ['coding_repo_search', 'search'],
  ['coding_shell_run', 'command'], ['update_plan', 'plan'],
  ['run_checks', 'checks'], ['mark_task_complete', 'complete'], ['report_blocked', 'blocked'],
  ['github_research', 'github'], ['retrieve_context', 'knowledge'], ['search_doc_index', 'doc-index'],
  ['read_research_page', 'page-read'], ['web_research', 'sources'], ['web_cite', 'citation'], ['write_report', 'report'],
  ['check_evidence_gate', 'evidence'], ['declare_claim', 'claim'],
]);

function object(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function fileName(path: unknown): string | undefined {
  if (typeof path !== 'string' || /[\x00-\x1f\x7f]|^[/\\]|:|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(path)) return;
  const name = path.split(/[\\/]/).pop();
  if (!name || !/^[\p{L}\p{N}_. -]{1,72}$/u.test(name) || /^(?:\.env|.*\.(?:key|pem)$)/i.test(name)) return;
  return name;
}

// Count affected lines in each exact replacement. No source text leaves the worker.
function changedLines(value: unknown) {
  const edit = object(value);
  const lines = (text: unknown) => typeof text === 'string' && text ? text.replace(/\n$/, '').split('\n') : [];
  const before = lines(edit.oldText);
  const after = lines(edit.newText);
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = 0;
  while (end + start < Math.min(before.length, after.length) &&
    before[before.length - end - 1] === after[after.length - end - 1]) end++;
  const times = typeof edit.expectedOccurrences === 'number' ? edit.expectedOccurrences : 1;
  return { added: (after.length - start - end) * times, removed: (before.length - start - end) * times };
}

export function projectProgress(taskId: string, name: string, result: unknown): WorkerProgress | undefined {
  const stage = stages.get(name);
  if (!stage) return;
  const data = object(object(result).output ?? result);
  const event: WorkerProgress = { taskId, stage };
  if (data.accepted === false || data.ok === false) return { taskId, stage: 'rejected' };
  if (['read', 'write', 'edit'].includes(stage)) event.file = fileName(data.path);
  if (stage === 'edit') {
    const edits = Array.isArray(data.edits) ? data.edits : [data.edit];
    for (const edit of edits) {
      const delta = changedLines(edit);
      event.added = (event.added ?? 0) + delta.added;
      event.removed = (event.removed ?? 0) + delta.removed;
    }
  }
  if (stage === 'plan' && Array.isArray(data.nodes)) {
    event.count = data.nodes.filter(n => object(n).status === 'verified').length;
    event.total = data.nodes.length;
  }
  if (stage === 'checks') {
    event.stage = data.passed === true ? 'passed' : 'failed';
    if (Array.isArray(data.checks)) {
      event.total = data.checks.length;
      event.count = data.checks.filter(c => object(c).exitCode === 0).length;
    }
  }
  if (stage === 'command' && data.exitCode !== 0) event.stage = 'command-failed';
  if (stage === 'sources') event.count = Array.isArray(data.sources) ? data.sources.length : 0;
  if (stage === 'files' && Array.isArray(data.files)) event.count = data.files.length;
  return event;
}

export function withProgress(tool: ToolDefinition, identity: string | (() => string), publish?: (event: WorkerProgress) => void): ToolDefinition {
  if (!publish || !stages.has(tool.name)) return tool;
  return {
    ...tool,
    async run(ctx) {
      const taskId = typeof identity === 'function' ? identity() : identity;
      if (tool.name === 'run_checks') publish({ taskId, stage: 'checking' });
      if (tool.name === 'web_research') publish({ taskId, stage: 'searching' });
      let result;
      try {
        result = await tool.run(ctx);
      } catch (error) {
        publish({ taskId, stage: 'error' });
        throw error;
      }
      if (tool.name === 'web_research') {
        const payload = object(result);
        const pages = object(payload.pages);
        const tried = Array.isArray(payload.providersTried) ? payload.providersTried : [];
        if (tried.includes('duckduckgo')) {
          const topic = Array.isArray(payload.sources) && payload.sources.some(s => s?.searchRoute === 'instant-answer');
          publish({ taskId, stage: topic ? 'duckduckgo-topic' : 'duckduckgo' });
        }
        if (tried.some(name => typeof name === 'string' && name.startsWith('openai-'))) {
          const usage = Array.isArray(payload.usage) ? payload.usage : [];
          const count = usage.reduce((n, item) => n + Number(object(item).searches ?? 0), 0);
          publish({ taskId, stage: 'openai-search', count });
        }
        if (typeof pages.read === 'number' && typeof pages.attempted === 'number') {
          publish({ taskId, stage: 'pages', count: pages.read, total: pages.attempted });
        }
      }
      const progress = projectProgress(taskId, tool.name, result);
      if (progress) publish(progress);
      return result ?? {};
    },
  };
}
