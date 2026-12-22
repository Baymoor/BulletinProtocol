// Jira owns tasks and their workflow. Bulletin stores a small receipt for a
// create request, but creates a board card only when a handoff is published.
import { createHash } from 'node:crypto';
import { asUser, route } from '@forge/api';
import { sql, type UpdateQueryResponse } from '@forge/sql';
import { AccessDenied, ISSUE_KEY, PROJECT_KEY, requireIssue, requireProject } from './access';
import { activeDirection } from './direction';
import { prepareSubmission } from './submission';

type Input = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const fail = (error: string, message: string) => ({ ok: false as const, error, message });
const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
const categories = new Map([
  ['to_do', 'To Do'], ['in_progress', 'In Progress'], ['done', 'Done'], ['all', ''],
]);

function jiraFailure(status: number) {
  if ([401, 403, 404].includes(status)) throw new AccessDenied();
  if (status === 429) return fail('RATE_LIMITED', 'Jira is busy. Wait before retrying.');
  return fail('JIRA_ERROR', 'Jira could not complete this request. Check the project and try again.');
}

// Jira descriptions use Atlassian Document Format. Read only visible text,
// never arbitrary node attributes, media or author account IDs.
interface Node { type: string; text?: string; content?: Node[] }
function plainText(node: Node): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  return (node.content ?? []).map(plainText).join(node.type === 'paragraph' || node.type === 'heading' ? '' : '\n');
}

interface JiraItem {
  key: string;
  fields: {
    project: { key: string };
    summary: string;
    description?: Node | null;
    status: { name: string };
    issuetype: { name: string };
  };
}

export async function listJiraTasks(input: Input) {
  const projectKey = text(input.projectKey).toUpperCase();
  const category = categories.get(input.status === undefined ? 'to_do' : text(input.status).toLowerCase());
  const limit = input.limit ?? 10;
  const token = input.nextPageToken;
  if (!PROJECT_KEY.test(projectKey) || category === undefined ||
      typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25 ||
      (token !== undefined && (typeof token !== 'string' || !token.trim() || token.length > 8192))) {
    return fail('INVALID_INPUT', 'Use a Jira project key, valid status category, page size 1–25 and optional page token.');
  }
  await requireProject(projectKey);

  // Only a validated project key and predefined categories enter the JQL.
  // Jira applies issue security for the signed-in user, even for search.
  const filter = category ? ` AND statusCategory = "${category}"` : '';
  const response = await asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST', headers,
    body: JSON.stringify({
      jql: `project = "${projectKey}"${filter} ORDER BY created DESC, key DESC`,
      fields: ['project', 'summary', 'description', 'issuetype', 'status'],
      maxResults: limit, nextPageToken: token,
    }),
  });
  if (!response.ok) return jiraFailure(response.status);
  const page: { issues: JiraItem[]; nextPageToken?: string } = await response.json();
  const tasks = page.issues.map(({ key, fields }) => {
    if (!ISSUE_KEY.test(key) || !key.startsWith(projectKey + '-') || fields?.project?.key !== projectKey) {
      throw new AccessDenied();
    }
    const description = fields.description ? plainText(fields.description) : '';
    return {
      issue_key: key, summary: fields.summary, status: fields.status.name, issue_type: fields.issuetype.name,
      description: description.slice(0, 4000), description_truncated: description.length > 4000,
    };
  });
  return { ok: true as const, project_key: projectKey, tasks, next_page_token: page.nextPageToken ?? null };
}

interface Receipt { fingerprint: string; issue_key: string | null }
async function findReceipt(key: string) {
  const result = await sql.prepare<Receipt>(
    'SELECT fingerprint, issue_key FROM task_receipts WHERE request_key = ?'
  ).bindParams(key).execute();
  return result.rows[0];
}

const uncertain = () => fail('CREATE_UNCONFIRMED',
  'Check Jira and list-tasks before continuing. This request may have created a task. Do not send a new ID.');

async function replay(row: Receipt, fingerprint: string, projectKey: string) {
  if (row.fingerprint !== fingerprint) return fail('SUBMISSION_CONFLICT', 'This ID belongs to another task request.');
  if (!row.issue_key) return uncertain();
  // Issue visibility can change after creation. Recheck it before returning a stored key.
  if ((await requireIssue(row.issue_key)).projectKey !== projectKey) throw new AccessDenied();
  return { ok: true as const, issue_key: row.issue_key, replayed: true };
}

interface IssueType { id: string; name: string; untranslatedName?: string; subtask: boolean }

export async function createJiraTask(input: Input, accountId: string) {
  const projectKey = text(input.projectKey).toUpperCase();
  const summary = text(input.summary);
  const description = text(input.description);
  const directionVersion = input.directionVersion;
  if (!PROJECT_KEY.test(projectKey) || !summary || summary.length > 255 || /[\r\n]/.test(summary) ||
      (input.description !== undefined && typeof input.description !== 'string') || description.length > 4000 ||
      typeof directionVersion !== 'number' || !Number.isSafeInteger(directionVersion) || directionVersion < 0) {
    return fail('INVALID_INPUT', 'Supply projectKey, a one-line title (1–255), optional description (up to 4000) and directionVersion.');
  }
  await requireProject(projectKey);
  // Before Jira assigns an issue key, the submission belongs to the project.
  const request = prepareSubmission({ accountId, issueKey: projectKey }, 'create-task', input.submissionId,
    { projectKey, summary, description, directionVersion });
  if (!request.ok) return request;
  const { submissionId, fingerprint } = request.submission;
  const key = createHash('sha256').update(JSON.stringify([accountId, projectKey, submissionId])).digest('hex');
  const previous = await findReceipt(key);
  if (previous) return replay(previous, fingerprint, projectKey);

  // Task IDs differ between projects. Never fall back to another work type.
  const meta = await asUser().requestJira(
    route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=200`, { headers }
  );
  if (!meta.ok) return jiraFailure(meta.status);
  const types: { issueTypes: IssueType[] } = await meta.json();
  const task = types.issueTypes.find(type => !type.subtask && (type.untranslatedName ?? type.name) === 'Task');
  if (!task?.id) return fail('TASK_UNAVAILABLE', 'No Task type is available to you here. Check Jira create permissions and project settings.');
  const direction = await activeDirection(projectKey);
  if (direction.version !== directionVersion) {
    return { ...fail('STALE_DIRECTION', 'Read get-direction again before creating a task.'), direction };
  }

  // Two clients can retry concurrently. Only the winner of the unique INSERT
  // may send the Jira request. An ambiguous timeout leaves the reservation in place.
  try {
    await sql.prepare<UpdateQueryResponse>(
      'INSERT INTO task_receipts (request_key, fingerprint) VALUES (?, ?)'
    ).bindParams(key, fingerprint).execute();
  } catch (error) {
    const winner = await findReceipt(key);
    if (!winner) throw error;
    return replay(winner, fingerprint, projectKey);
  }
  const fields = {
    project: { key: projectKey }, issuetype: { id: task.id }, summary,
    description: description ? {
      type: 'doc', version: 1,
      content: description.split(/\r\n?|\n/).map(line => ({
        type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [],
      })),
    } : undefined,
  };
  try {
    const response = await asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST', headers, body: JSON.stringify({ fields }),
    });
    if (!response.ok) {
      // Only a definite refusal permits another attempt. A server error
      // could arrive after Jira already created the task.
      if (![400, 401, 403, 404, 422, 429].includes(response.status)) return uncertain();
      await sql.prepare<UpdateQueryResponse>(
        'DELETE FROM task_receipts WHERE request_key = ? AND issue_key IS NULL'
      ).bindParams(key).execute();
      if ([400, 422].includes(response.status)) {
        return fail('TASK_REJECTED', 'Check the Task fields required by this project. Create it in Jira if extra fields are mandatory.');
      }
      return jiraFailure(response.status);
    }
    const issue: { key: string } = await response.json();
    if (!ISSUE_KEY.test(issue.key) || !issue.key.startsWith(projectKey + '-')) return uncertain();
    await sql.prepare<UpdateQueryResponse>(
      'UPDATE task_receipts SET issue_key = ? WHERE request_key = ?'
    ).bindParams(issue.key, key).execute();
    return { ok: true as const, issue_key: issue.key, replayed: false };
  } catch (error) {
    if (error instanceof AccessDenied) throw error;
    return uncertain();
  }
}
