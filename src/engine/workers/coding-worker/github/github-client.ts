export interface GithubIssueSummary {
  number: number;
  title: string;
  state: string;
  url?: string;
}

export interface GithubPullRequestSummary extends GithubIssueSummary {
  headRef?: string;
  headRepository?: string;
  headRefOid?: string;
  baseRef?: string;
  isDraft?: boolean;
  viewerPermission?: 'READ' | 'TRIAGE' | 'WRITE' | 'MAINTAIN' | 'ADMIN';
  /** Only flags explicitly reported by GitHub for the base repository. */
  repositoryPermissions?: Partial<Record<'pull' | 'triage' | 'push' | 'maintain' | 'admin', boolean>>;
}

export interface GithubCheckSummary {
  name: string;
  status: string;
  conclusion?: string;
  detailsUrl?: string;
}

export interface GithubCommentSummary {
  id: string;
  author?: string;
  body: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface GithubReviewThreadSummary {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path?: string;
  line?: number;
  originalLine?: number;
  comments: GithubCommentSummary[];
}

export interface GithubWriteSummary {
  status: string;
  url?: string;
  id?: string;
  stdout?: string;
  branchName?: string;
  runId?: string;
  forkName?: string;
}

export interface GitHubClient {
  getDefaultBranch?(owner: string, repo: string): Promise<string>;
  getIssue(owner: string, repo: string, issueNumber: number): Promise<GithubIssueSummary>;
  listIssues?(owner: string, repo: string, state?: string): Promise<GithubIssueSummary[]>;
  getPullRequest(owner: string, repo: string, pullRequestNumber: number): Promise<GithubPullRequestSummary>;
  listPullRequests?(owner: string, repo: string, state?: string): Promise<GithubPullRequestSummary[]>;
  listPullRequestChecks(owner: string, repo: string, pullRequestNumber: number): Promise<GithubCheckSummary[]>;
  listPullRequestComments?(owner: string, repo: string, pullRequestNumber: number): Promise<GithubCommentSummary[]>;
  listPullRequestReviewThreads?(owner: string, repo: string, pullRequestNumber: number): Promise<GithubReviewThreadSummary[]>;
  createPullRequest?(input: {
    owner: string;
    repo: string;
    title: string;
    body: string;
    base: string;
    head: string;
    draft: boolean;
  }): Promise<GithubWriteSummary>;
  createBranchFromPullRequest?(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    branchName: string;
    cwd?: string;
  }): Promise<GithubWriteSummary>;
  createReviewComment?(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    body: string;
    path: string;
    line: number;
    side?: string;
    commitId?: string;
    inReplyTo?: string;
    cwd?: string;
  }): Promise<GithubWriteSummary>;
  rerunCheck?(input: {
    owner: string;
    repo: string;
    runId: string;
    rerunFailedJobs?: boolean;
    cwd?: string;
  }): Promise<GithubWriteSummary>;
  forkRepository?(input: {
    owner: string;
    repo: string;
    organization?: string;
  }): Promise<GithubWriteSummary>;
  updatePullRequest?(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    title?: string;
    body?: string;
    base?: string;
  }): Promise<GithubWriteSummary>;
  setPullRequestReady?(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    ready: boolean;
  }): Promise<GithubWriteSummary>;
  commentOnPullRequest?(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    body: string;
  }): Promise<GithubWriteSummary>;
  updateIssue?(input: {
    owner: string;
    repo: string;
    issueNumber: number;
    title?: string;
    body?: string;
  }): Promise<GithubWriteSummary>;
  updateReviewThread?(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    threadId: string;
    commentId?: number;
    replyBody?: string;
    resolve?: boolean;
  }): Promise<GithubWriteSummary>;
}
