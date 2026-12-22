import { asUser, route, type Route } from '@forge/api';
import { ISSUE_KEY } from './contracts';
export { ISSUE_KEY };

export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,31}$/;

export class AccessDenied extends Error {}

// Forge asks a new user to allow access when it receives this error. If we
// catch it and show our own message, that user is never asked. Pass it on.
export const needsConsent = (error: unknown) =>
  error instanceof Error && error.name === 'NEEDS_AUTHENTICATION_ERR';

interface JiraAttachment {
  id: string;
  filename: string;
  mimeType?: string;
  size?: number;
  created?: string;
  content?: string;
}

interface IssueResponse {
  key: string;
  fields: { project: { key: string }; attachment?: JiraAttachment[] };
}

// Forge SQL is shared by the installation. Every caller, including a panel
// resolver, must pass a Jira check before we look up any shared data.
// Missing remote consent can make asUser fail. Never retry as the app since
// that would replace the user's issue security rules with the app's access.
async function readAsCaller<T>(path: Route): Promise<T> {
  const response = await asUser().requestJira(path, { headers: { Accept: 'application/json' } });
  if ([401, 403, 404].includes(response.status)) {
    // Give the same response for absent and hidden issues.
    throw new AccessDenied();
  }
  if (!response.ok) throw new Error(`Jira lookup failed (HTTP ${response.status})`);
  return response.json();
}

export async function requireProject(projectKey: string) {
  if (!PROJECT_KEY.test(projectKey)) throw new AccessDenied();
  const project = await readAsCaller<{ key: string; lead?: { accountId?: string } }>(route`/rest/api/3/project/${projectKey}`);
  // Jira may redirect an old key. Never apply permission for the new key
  // to records that are still indexed by the old one.
  if (project?.key !== projectKey) throw new AccessDenied();
  return project;
}

// A lead can be reassigned in Jira. Check it as the signed-in user on every
// decision, even if the panel already showed the Answer button when it loaded.
export async function isProjectLead(projectKey: string, accountId: string): Promise<boolean> {
  const project = await requireProject(projectKey);
  return Boolean(accountId) && project.lead?.accountId === accountId;
}

export async function requireIssue(issueKey: string, includeAttachments = false) {
  if (!ISSUE_KEY.test(issueKey)) throw new AccessDenied();
  const path = includeAttachments
    ? route`/rest/api/3/issue/${issueKey}?fields=project,attachment`
    : route`/rest/api/3/issue/${issueKey}?fields=project`;
  const issue = await readAsCaller<IssueResponse>(path);
  const projectKey = issue?.fields?.project?.key;
  if (issue?.key !== issueKey || projectKey !== issueKey.split('-')[0]) throw new AccessDenied();

  return {
    projectKey,
    attachments: (issue.fields.attachment ?? []).map(file => ({
      attachment_id: String(file.id),
      filename: file.filename,
      mime_type: file.mimeType ?? null,
      size_bytes: file.size ?? null,
      created: file.created ?? null,
      content_url: file.content ?? null,
    })),
  };
}
