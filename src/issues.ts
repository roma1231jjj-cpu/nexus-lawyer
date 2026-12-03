export type IssueKind = 'note' | 'blocked' | 'recovered';

export type AppIssue = {
  file: string;
  backup?: string;
  blocked?: boolean;
  note?: string;
};

export const issueKind = (issue: AppIssue): IssueKind => (issue.note ? 'note' : issue.blocked ? 'blocked' : 'recovered');

export const issueKey = (issue: AppIssue) => `${issueKind(issue)}|${issue.file}|${issue.backup ?? ''}|${issue.note ?? ''}`;

export const mergeIssues = (existing: AppIssue[], incoming: AppIssue[]): AppIssue[] => {
  const seen = new Set(existing.map(issueKey));
  const added: AppIssue[] = [];
  for (const issue of incoming) {
    const key = issueKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(issue);
  }
  return [...existing, ...added];
};

export const dismissIssue = (existing: AppIssue[], issue: AppIssue): AppIssue[] => {
  const key = issueKey(issue);
  return existing.filter((item) => issueKey(item) !== key);
};
