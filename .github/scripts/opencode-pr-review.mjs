const marker = '<!-- opencode-pr-review -->';

export async function resolveReviewPullRequest(github, context) {
  const run = context.payload.workflow_run;
  if (run?.event !== 'pull_request' || run.conclusion !== 'success' || !run.head_repository?.id) return null;
  const { data: workflow } = await github.rest.actions.getWorkflow({
    ...context.repo, workflow_id: run.workflow_id,
  });
  if (workflow.path !== '.github/workflows/opencode-pr-review-request.yml') return null;
  const references = run.pull_requests?.length ? run.pull_requests
    : await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit, {
      ...context.repo, commit_sha: run.head_sha, per_page: 100,
    });
  const repository = `${context.repo.owner}/${context.repo.repo}`.toLowerCase();
  const matches = [];
  for (const reference of references) {
    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: reference.number });
    if (pr.state === 'open' && pr.head.sha === run.head_sha && pr.head.ref === run.head_branch
      && pr.head.repo?.id === run.head_repository?.id
      && pr.base.repo?.full_name?.toLowerCase() === repository) matches.push(pr);
  }
  if (matches.length > 1) throw new Error('Workflow run is associated with multiple current PRs');
  return matches[0] ?? null;
}

export function extractReview(raw) {
  const messages = new Map();
  for (const line of raw.split(/\r?\n/).filter((line) => line.trim())) {
    const event = JSON.parse(line);
    if (event.type === 'error') throw new Error('OpenCode returned an error');
    if (event.type !== 'text' || typeof event.part?.text !== 'string') continue;
    const id = event.part.messageID;
    messages.set(id, (messages.get(id) ?? '') + event.part.text);
  }
  const report = [...messages.values()].filter((text) => text.trim()).at(-1)?.trim();
  if (!report) throw new Error('OpenCode returned no review text');
  return report;
}

export async function publishReview(github, context, report, reportUrl = '') {
  const pr = context.payload.pull_request;
  const { data: current } = await github.rest.pulls.get({
    ...context.repo,
    pull_number: pr.number,
  });
  if (current.state !== 'open' || current.head.sha !== pr.head.sha) return null;

  const runUrl = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
  const text = report.replaceAll('@', '@\u200b');
  const excerpt = text.length > 50000
    ? text.slice(0, 50000) + (reportUrl ? '\n\n摘要较长，请下载完整分析报告。' : '\n\n报告过长，完整结果请查看工作流 Summary。')
    : text;
  const body = [
    marker,
    '## OpenCode 自动审查',
    `审查提交：\`${pr.head.sha.slice(0, 7)}\` · [运行日志](${runUrl})`,
    excerpt,
    reportUrl ? `[下载完整分析报告](${reportUrl})` : '',
    '---\n本结果来自 AI 静态代码审查，未执行 PR 代码或测试；请结合人工审查判断。',
  ].filter(Boolean).join('\n\n');
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: pr.number,
    per_page: 100,
  });
  const existing = comments.findLast((comment) =>
    comment.user?.login === 'github-actions[bot]' && comment.body?.startsWith(marker));
  const result = existing
    ? await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body })
    : await github.rest.issues.createComment({ ...context.repo, issue_number: pr.number, body });
  return result.data.html_url;
}
